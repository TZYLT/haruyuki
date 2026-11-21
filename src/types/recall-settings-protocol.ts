import type { RecallDisplay } from "@/reminders/recall-display";
import type { RecallDiversity } from "@/reminders/recall-port";
import type { AgentRuntimeScope } from "./runtime-scope";

/**
 * P-11 · `recall_settings_get` / `recall_settings_set` (《53-1》§2.2).
 *
 * The proposal asked for `recall_config_get` / `recall_config_update` /
 * `recall_rebuild`; the first two were rejected because `embedding_*` already
 * owns `enabled` / `model` / `built_at` / `size_bytes` / rebuild / cancel on the
 * wire (`@/types/embedding-protocol`), and a second source for the same
 * `enabled` is guaranteed drift. What is genuinely missing is the ten scalar
 * knobs of **passive** recall — `RecallSettingKey` in `@/recall-settings` —
 * which are global settings with no protocol surface at all.
 *
 * ## Wire spelling
 *
 * The stored settings keys carry a `recall` prefix (`recallLimit`) because they
 * sit in one flat record beside every other preference. On the wire the prefix
 * is redundant — the command and response already say `recall_settings`, and a
 * response field called `recallLimit` would read as `recall_settings.limit`
 * twice. So the wire uses the non-prefixed semantic names, which are exactly
 * the field names of `ResolvedRecallSettings` (the shape every reader already
 * consumes). The mapping back to the stored keys lives in one table in
 * `@/websocket/listener/commands/recall-settings`; nothing else may spell it.
 *
 * ## Scope
 *
 * These knobs are **global** (《26》§10.2 item 7): the recall provider runs on
 * the turn path where there is no project scope to read. `runtime` is therefore
 * an identity field, not a target: it says which conversation is asking, and
 * `recall_settings_set` still writes the one global settings record. Do not use
 * it to read or write per-agent recall settings — `updateSettings` has no agent
 * dimension, so a per-agent write here would silently be global anyway.
 */

/**
 * Every recall knob resolved, in wire spelling.
 *
 * Field-for-field the `ResolvedRecallSettings` shape; `enabled` is the passive
 * recall switch only (`recallEnabled`), never the vector index's
 * (`recallEmbeddingEnabled`), which stays behind `embedding_*`.
 */
export interface RecallSettingsSnapshot {
  /** Passive recall master switch; arguably `false` = "never search". */
  enabled: boolean;
  /** Wall-clock budget per turn in ms; `0` = no budget. */
  timeoutMs: number;
  /** User turns a recalled passage stays suppressed for; `0` = no window. */
  dedupTurns: number;
  /** Passages injected per turn, across both sources. */
  limit: number;
  /** Characters kept per passage before truncation. */
  excerptCharacters: number;
  /** Hard ceiling on the injected excerpt text. */
  totalCharacters: number;
  /** Relative score floor as a share of the best surviving score, `[0, 1]`. */
  minScoreRatio: number;
  /** How the slots are shared out. */
  diversity: RecallDiversity;
  /** Memory context: lines on each side of the hit line. */
  excerptLines: number;
  /** How much of an injected block the transcript shows. */
  display: RecallDisplay;
}

/**
 * The writable subset: exactly the ten scalar knobs, every one optional.
 *
 * A key that is present is written; a key that is absent is left untouched, so
 * an old client that only knows about `limit` keeps working when the family
 * grows. The handler validates the whole patch before writing any of it
 * (all-or-nothing), so a partially-invalid patch writes nothing at all.
 */
export type RecallSettingsPatch = Partial<RecallSettingsSnapshot>;

export interface RecallSettingsGetCommand {
  type: "recall_settings_get";
  request_id: string;
  /** Identity of the asking conversation; the settings themselves are global. */
  runtime: AgentRuntimeScope;
}

export interface RecallSettingsSetCommand {
  type: "recall_settings_set";
  request_id: string;
  /** Identity of the asking conversation; the write is still global. */
  runtime: AgentRuntimeScope;
  patch: RecallSettingsPatch;
}

export interface RecallSettingsGetResponseMessage {
  type: "recall_settings_get_response";
  request_id: string;
  success: boolean;
  /** The resolved snapshot; `null` only when the read itself failed. */
  settings: RecallSettingsSnapshot | null;
  error?: string;
}

export interface RecallSettingsSetResponseMessage {
  type: "recall_settings_set_response";
  request_id: string;
  success: boolean;
  /**
   * The snapshot **read back after the write**, not an echo of the patch: the
   * resolver is the single owner of defaults and clamping, so what a client
   * renders is what the turn path will actually use.
   *
   * `null` on failure — and a rejected patch writes nothing, so the values a
   * client already had are still current.
   */
  settings: RecallSettingsSnapshot | null;
  error?: string;
}

export type RecallSettingsProtocolCommand =
  | RecallSettingsGetCommand
  | RecallSettingsSetCommand;

export type RecallSettingsProtocolResponseMessage =
  | RecallSettingsGetResponseMessage
  | RecallSettingsSetResponseMessage;
