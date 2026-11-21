import type WebSocket from "ws";
import {
  type RecallSettingKey,
  type ResolvedRecallSettings,
  readRecallSettings,
} from "@/recall-settings";
import { isRecallDisplay } from "@/reminders/recall-display";
import { isRecallDiversity } from "@/reminders/recall-port";
import { resetRecallRuntime } from "@/reminders/recall-runtime";
import { type Settings, settingsManager } from "@/settings-manager";
import type {
  RecallSettingsGetCommand,
  RecallSettingsGetResponseMessage,
  RecallSettingsSetCommand,
  RecallSettingsSetResponseMessage,
  RecallSettingsSnapshot,
} from "@/types/recall-settings-protocol";
import { getErrorMessage } from "@/utils/error";
import {
  isRecallSettingsGetCommand,
  isRecallSettingsSetCommand,
} from "@/websocket/listener/recall-settings-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * P-11 · `recall_settings_get` / `recall_settings_set` (《53-1》§2.2, 《53-2》D-3).
 *
 * Passive recall's ten scalar knobs are global settings with no protocol
 * surface; the vector index's `enabled` / `model` / rebuild path is *not* here,
 * because `embedding_*` already owns it and two sources for one switch drift.
 *
 * ## Write path (D-3, binding)
 *
 * `applyRecallSettingsChange` in `@/cli/commands/recall` is the TUI's writer, and
 * `cli/` sits above `websocket/` (see `scripts/check-layer-boundaries.js`), so
 * the listener may not import it. This handler therefore calls
 * `settingsManager.updateSettings(patch)` itself and answers with
 * `readRecallSettings()` read back — the same two steps the CLI helper performs,
 * minus its TUI-only display push. The single key mapping table below is the
 * only place that knows the stored `recall*` names.
 *
 * Writes here are **global**: `runtime` is the asking conversation's identity,
 * never a target. `updateSettings` has no agent dimension, so a per-agent write
 * would silently be global anyway; do not pretend otherwise.
 *
 * ## All-or-nothing
 *
 * The whole patch is validated before any write. One invalid value means the
 * settings record is untouched and the answer is `success: false` with the
 * offending field named — a half-applied patch would leave the turn path in a
 * state the caller never asked for, and (worse) would look successful.
 */

/** The command's async work is queued here; see the family entry below. */
export type RecallSettingsProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

type RecallSettingsSend = (payload: unknown) => boolean;

/** Error prefix; the offending field name follows after the colon. */
export const INVALID_RECALL_SETTINGS_PATCH = "invalid_recall_settings_patch";

/** The wire field order, so the first reported error is deterministic. */
const RECALL_SETTINGS_FIELDS = [
  "enabled",
  "timeoutMs",
  "dedupTurns",
  "limit",
  "excerptCharacters",
  "totalCharacters",
  "minScoreRatio",
  "diversity",
  "excerptLines",
  "display",
] as const satisfies readonly (keyof RecallSettingsSnapshot)[];

type RecallSettingsField = (typeof RECALL_SETTINGS_FIELDS)[number];

/**
 * The one mapping table: wire name → stored settings key.
 *
 * Written out in full rather than derived by prefixing, because the two sides do
 * not agree on `enabled` (`recallEnabled`) and a derivation rule that special-
 * cases one key is harder to audit than a table a reader can check by eye.
 */
const RECALL_SETTING_KEYS = {
  enabled: "recallEnabled",
  timeoutMs: "recallTimeoutMs",
  dedupTurns: "recallDedupTurns",
  limit: "recallLimit",
  excerptCharacters: "recallExcerptCharacters",
  totalCharacters: "recallTotalCharacters",
  minScoreRatio: "recallMinScoreRatio",
  diversity: "recallDiversity",
  excerptLines: "recallExcerptLines",
  display: "recallDisplay",
} as const satisfies Record<RecallSettingsField, RecallSettingKey>;

function createRecallSettingsSend(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): RecallSettingsSend {
  return (payload) =>
    safeSocketSend(
      socket,
      payload,
      "listener_recall_settings_send_failed",
      "listener_recall_settings_protocol",
    );
}

/** The resolved knobs, in wire spelling. Explicit so the wire cannot grow an
 * `ResolvedRecallSettings` field by accident. */
export function toRecallSettingsSnapshot(
  settings: ResolvedRecallSettings,
): RecallSettingsSnapshot {
  return {
    enabled: settings.enabled,
    timeoutMs: settings.timeoutMs,
    dedupTurns: settings.dedupTurns,
    limit: settings.limit,
    excerptCharacters: settings.excerptCharacters,
    totalCharacters: settings.totalCharacters,
    minScoreRatio: settings.minScoreRatio,
    diversity: settings.diversity,
    excerptLines: settings.excerptLines,
    display: settings.display,
  };
}

/**
 * One field's domain, or `null` when it is acceptable.
 *
 * The counts accept `0` because for every one of them `0` means "off" rather
 * than "unset" (`resolveRecallSettings`' `resolveCount` keeps it), and they
 * reject fractions because the resolver truncates — accepting `2.5` would write
 * a value the reader silently turns into `2`. `minScoreRatio` is `[0, 1]`
 * because above `1` no score can clear the floor and the feature would search
 * every turn and inject nothing.
 */
function fieldError(field: RecallSettingsField, value: unknown): string | null {
  switch (field) {
    case "enabled":
      // Only a boolean is writable. `resolveRecallSettings` reads
      // `record.recallEnabled !== false`, so a non-boolean would *not* disable
      // recall — accepting it would write a value whose meaning contradicts the
      // client's intent, which is the silent-failure shape the resolver's own
      // comment forbids.
      return typeof value === "boolean" ? null : "must be a boolean";
    case "minScoreRatio":
      return typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= 1
        ? null
        : "must be a number in [0, 1]";
    case "diversity":
      return isRecallDiversity(value)
        ? null
        : 'must be one of "none", "file", "split"';
    case "display":
      return isRecallDisplay(value)
        ? null
        : 'must be one of "silent", "summary", "full"';
    default:
      return typeof value === "number" && Number.isInteger(value) && value >= 0
        ? null
        : "must be an integer >= 0";
  }
}

/**
 * The whole patch's verdict, before anything is written.
 *
 * Unknown fields are rejected rather than ignored: a typo (`excerptLine`) that
 * was silently dropped would answer `success: true` while changing nothing, and
 * the client would render a value the turn path never uses.
 */
function validatePatch(
  patch: Record<string, unknown>,
): { error: string } | null {
  for (const field of RECALL_SETTINGS_FIELDS) {
    if (!Object.hasOwn(patch, field)) continue;
    const message = fieldError(field, patch[field]);
    if (message) {
      return { error: `${INVALID_RECALL_SETTINGS_PATCH}: ${field} ${message}` };
    }
  }
  for (const key of Object.keys(patch)) {
    if (!(RECALL_SETTINGS_FIELDS as readonly string[]).includes(key)) {
      return {
        error: `${INVALID_RECALL_SETTINGS_PATCH}: unknown field "${key}"`,
      };
    }
  }
  return null;
}

/**
 * Map a validated wire patch onto the stored keys, present fields only.
 *
 * `Object.assign` rather than a per-field assignment: the table above is the
 * only list, so a field added to the wire but forgotten here is the one thing
 * this cannot hide — the table is `satisfies Record<RecallSettingsField, …>`,
 * which fails to compile when it is incomplete.
 */
function toSettingsPatch(patch: Record<string, unknown>): Partial<Settings> {
  const update: Partial<Settings> = {};
  for (const field of RECALL_SETTINGS_FIELDS) {
    if (!Object.hasOwn(patch, field)) continue;
    Object.assign(update, { [RECALL_SETTING_KEYS[field]]: patch[field] });
  }
  return update;
}

/** `recall_settings_get`: the ten resolved values. Never writes. */
export function handleRecallSettingsGetCommand(
  command: RecallSettingsGetCommand,
): RecallSettingsGetResponseMessage {
  try {
    return {
      type: "recall_settings_get_response",
      request_id: command.request_id,
      success: true,
      settings: toRecallSettingsSnapshot(readRecallSettings()),
    };
  } catch (error) {
    return {
      type: "recall_settings_get_response",
      request_id: command.request_id,
      success: false,
      settings: null,
      error: getErrorMessage(error),
    };
  }
}

/**
 * `recall_settings_set`: validate the whole patch, then write it, then read it
 * back. A rejected patch writes **nothing**.
 */
export function handleRecallSettingsSetCommand(
  command: RecallSettingsSetCommand,
): RecallSettingsSetResponseMessage {
  const patch = command.patch as unknown as Record<string, unknown>;
  const invalid = validatePatch(patch);
  if (invalid) {
    return {
      type: "recall_settings_set_response",
      request_id: command.request_id,
      success: false,
      settings: null,
      error: invalid.error,
    };
  }

  const update = toSettingsPatch(patch);
  try {
    settingsManager.updateSettings(update);
    // `/recall on` is the only recovery from a tripped breaker (the trip is
    // deliberately not persisted), so "on" has to clear it here too — otherwise
    // a client that re-enables recall gets a feature that stays off for this
    // process. Same rule as `applyRecallSettingsChange`; `reminders/` is below
    // `websocket/`, so the import is allowed where the CLI helper's is not.
    if (update.recallEnabled === true) resetRecallRuntime();
    // Read back rather than echo the patch: the resolver owns defaults and
    // clamping, so this is what the turn path will actually use.
    return {
      type: "recall_settings_set_response",
      request_id: command.request_id,
      success: true,
      settings: toRecallSettingsSnapshot(readRecallSettings()),
    };
  } catch (error) {
    return {
      type: "recall_settings_set_response",
      request_id: command.request_id,
      success: false,
      settings: null,
      error: getErrorMessage(error),
    };
  }
}

async function respondToRecallSettingsCommand(
  command: RecallSettingsGetCommand | RecallSettingsSetCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): Promise<void> {
  const send = createRecallSettingsSend(socket, safeSocketSend);
  try {
    switch (command.type) {
      case "recall_settings_get":
        send(handleRecallSettingsGetCommand(command));
        return;
      case "recall_settings_set":
        send(handleRecallSettingsSetCommand(command));
        return;
    }
  } catch (error) {
    // The responders catch their own failures; this is the last net so a
    // detached task can never reject into a void — the listener does not await
    // it, so nothing would see the rejection. A send path that throws while
    // reporting the failure is swallowed here for the same reason: there is no
    // channel left to report it on.
    try {
      send({
        type:
          command.type === "recall_settings_get"
            ? "recall_settings_get_response"
            : "recall_settings_set_response",
        request_id: command.request_id,
        success: false,
        settings: null,
        error: getErrorMessage(error),
      });
    } catch {
      // Deliberately empty: the frame is already undeliverable.
    }
  }
}

/**
 * Family dispatch: claim exactly the two `recall_settings_*` commands, queue the
 * reply off the router's await path, and let the other families see the rest.
 *
 * Synchronous by contract — `true` means "this family owns the frame" — with the
 * async body handed to `runDetachedListenerTask`, the same shape as
 * `handleUsageProtocolCommand` and `handleTopicsProtocolCommand`.
 */
export function handleRecallSettingsCommand(
  parsed: unknown,
  context: RecallSettingsProtocolCommandContext,
): boolean {
  const { socket, safeSocketSend, runDetachedListenerTask } = context;
  if (
    !isRecallSettingsGetCommand(parsed) &&
    !isRecallSettingsSetCommand(parsed)
  ) {
    return false;
  }

  const command = parsed;
  runDetachedListenerTask("recall_settings_command", async () => {
    await respondToRecallSettingsCommand(command, socket, safeSocketSend);
  });
  return true;
}
