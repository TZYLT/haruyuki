import type { PermissionTier } from "@/cron/cron-types";
import {
  DREAM_MAX_BUDGET_TOKENS,
  type DreamNoteAppendCommand,
  type DreamNoteRemoveCommand,
  type DreamNotesClearCommand,
  type DreamNotesListCommand,
  type DreamRunCommand,
  type DreamStatusCommand,
  type GetDreamSettingsCommand,
  type SetDreamSettingsCommand,
} from "@/types/dream-protocol";
import { DREAM_TIERS, type DreamTier } from "@/types/dream-run-metadata";
import { isAgentRuntimeScope, isObjectRecord } from "./protocol-validation";

const PERMISSION_TIERS: readonly PermissionTier[] = [
  "standard",
  "acceptEdits",
  "unrestricted",
];

function isPermissionTier(value: unknown): value is PermissionTier {
  return (
    typeof value === "string" &&
    (PERMISSION_TIERS as readonly string[]).includes(value)
  );
}

function isIdleWindow(value: unknown): boolean {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value.start === "string" &&
    /^\d{2}:\d{2}$/.test(value.start) &&
    typeof value.end === "string" &&
    /^\d{2}:\d{2}$/.test(value.end)
  );
}

/**
 * Why a dream settings patch is unacceptable, or `null` when it is fine.
 *
 * The one value-domain rule for the family, exported so the **handler** can use
 * it instead of the guard: a guard that rejects a frame makes the router drop it
 * unanswered, and a client that typed a negative budget would only see its
 * request time out. Every check here is the check the guard used to make, and
 * every message names the field so the refusal is actionable; the acceptance
 * set is unchanged.
 */
export function dreamSettingsPatchError(value: unknown): string | null {
  if (!isObjectRecord(value)) return "settings must be an object";
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    return "enabled must be a boolean";
  }
  if (
    value.permissionMode !== undefined &&
    !isPermissionTier(value.permissionMode)
  ) {
    return `permissionMode must be one of ${PERMISSION_TIERS.join(", ")}`;
  }
  if (value.idleWindows !== undefined) {
    if (!Array.isArray(value.idleWindows)) {
      return "idleWindows must be an array";
    }
    const invalidIndex = value.idleWindows.findIndex(
      (window) => !isIdleWindow(window),
    );
    if (invalidIndex !== -1) {
      return `idleWindows[${invalidIndex}] must be {start: "HH:MM", end: "HH:MM"}`;
    }
  }
  for (const key of [
    "silenceMinutes",
    "pressureThreshold",
    "maxPerRun",
    "overBudgetApprovals",
  ] as const) {
    const field = value[key];
    if (
      field !== undefined &&
      (!Number.isInteger(field) || (field as number) < 0)
    ) {
      return `${key} must be an integer >= 0`;
    }
  }
  if (value.budgetFactor !== undefined) {
    if (typeof value.budgetFactor !== "number") {
      return "budgetFactor must be a number > 0";
    }
    if (!(value.budgetFactor > 0)) {
      return "budgetFactor must be a number > 0";
    }
  }
  const maxPerDay = value.maxPerDay;
  if (maxPerDay !== undefined && maxPerDay !== null) {
    if (
      typeof maxPerDay !== "number" ||
      !Number.isInteger(maxPerDay) ||
      maxPerDay < 0
    ) {
      return "maxPerDay must be null or an integer >= 0";
    }
  }
  const timeLimitMinutes = value.timeLimitMinutes;
  if (timeLimitMinutes !== undefined && timeLimitMinutes !== null) {
    if (
      typeof timeLimitMinutes !== "number" ||
      !Number.isInteger(timeLimitMinutes) ||
      timeLimitMinutes <= 0
    ) {
      return "timeLimitMinutes must be null or an integer > 0";
    }
  }
  if (value.tiers !== undefined) {
    if (!isObjectRecord(value.tiers)) {
      return "tiers must be an object";
    }
    const invalidTier = DREAM_TIERS.find(
      (tier: DreamTier) =>
        value.tiers !== undefined &&
        isObjectRecord(value.tiers) &&
        value.tiers[tier] !== undefined &&
        typeof value.tiers[tier] !== "boolean",
    );
    if (invalidTier !== undefined) {
      return `tiers.${invalidTier} must be a boolean`;
    }
  }
  if (
    value.autoTrigger !== undefined &&
    typeof value.autoTrigger !== "boolean"
  ) {
    return "autoTrigger must be a boolean";
  }
  return null;
}

export function isDreamStatusCommand(
  value: unknown,
): value is DreamStatusCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "dream_status" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime)
  );
}

/**
 * Why a `dream_run` budget is unacceptable, or `null` when it is fine.
 *
 * Value-domain rule for the one optional launch field: the guard claims the
 * frame (so a bad budget still gets an answer) and the handler runs this before
 * the launcher, exactly like the settings patch. `Number.isSafeInteger` is the
 * engine's own ceiling — the per-run setting is bounded to the same value.
 */
export function dreamRunBudgetError(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return `budget_tokens must be an integer between 1 and ${DREAM_MAX_BUDGET_TOKENS}`;
  }
  return null;
}

export function isDreamRunCommand(value: unknown): value is DreamRunCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "dream_run" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime) &&
    (value.trigger === undefined || value.trigger === "manual")
  );
}

export function isGetDreamSettingsCommand(
  value: unknown,
): value is GetDreamSettingsCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "get_dream_settings" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime)
  );
}

/**
 * Envelope guard for `set_dream_settings`.
 *
 * The patch and the scope are **not** validated here, deliberately: a guard that
 * rejects them makes the router drop the frame unanswered, and a client that sent
 * a negative budget or an unknown scope would only see its request time out. The
 * handler runs `dreamSettingsPatchError` and checks the scope, then answers with
 * `invalid_dream_settings_patch: …` / its scope sentence and writes nothing.
 *
 * Only the shape the handler dereferences is required: the discriminant, a
 * non-empty request id, an agent runtime scope. `settings` may be any value; the
 * handler refuses a non-object one with a reason instead of having the guard
 * swallow the frame.
 */
export function isSetDreamSettingsCommand(
  value: unknown,
): value is SetDreamSettingsCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "set_dream_settings" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime)
  );
}

// ── Dream notes (F-06 §2.5) ──────────────────────────────────────────
//
// Shape-only validation: the queue's own rules (1–2000 characters, 50-note
// cap) are answered by the handler with their specific reason, so a note that
// is merely too long still reaches the store instead of being dropped here as
// an unparseable frame.

export function isDreamNoteAppendCommand(
  value: unknown,
): value is DreamNoteAppendCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "dream_note_append" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime) &&
    typeof value.text === "string"
  );
}

export function isDreamNotesListCommand(
  value: unknown,
): value is DreamNotesListCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "dream_notes_list" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime)
  );
}

export function isDreamNoteRemoveCommand(
  value: unknown,
): value is DreamNoteRemoveCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "dream_note_remove" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime) &&
    typeof value.note_id === "string" &&
    value.note_id.length > 0
  );
}

/**
 * Shape-only guard for `dream_notes_clear`: the envelope carries no id, so the
 * runtime scope is the whole payload and the handler needs nothing else.
 */
export function isDreamNotesClearCommand(
  value: unknown,
): value is DreamNotesClearCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "dream_notes_clear" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime)
  );
}
