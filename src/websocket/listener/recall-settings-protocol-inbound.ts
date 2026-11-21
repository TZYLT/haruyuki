import type {
  RecallSettingsGetCommand,
  RecallSettingsSetCommand,
} from "@/types/recall-settings-protocol";
import type { AgentRuntimeScope } from "@/types/runtime-scope";
import { isAgentRuntimeScope, isObjectRecord } from "./protocol-validation";

/**
 * Inbound validation for the P-11 `recall_settings_*` family (《53-1》§2.2).
 *
 * Beside the other family guards so the pinned `protocol-inbound.ts` only grows
 * by OR-chain entries: the command shapes live in
 * `@/types/recall-settings-protocol`.
 *
 * ## Why the patch is not value-typed here
 *
 * The set handler promises all-or-nothing writes: an invalid patch must be
 * **answered** with `success: false` and an `error`, not dropped. The router
 * silently discards a frame no guard claims (`parseServerMessage` returns
 * `null`), so a guard that rejected `{limit: -1}` would turn a diagnosable
 * rejection into a client timeout. The guards therefore claim the envelope and
 * the fact that `patch` is a plain object; **every value check belongs to the
 * handler**, which owns the one key mapping table and can answer an error frame.
 *
 * This is the same split `embedding_config_set` makes: the guard is the claim
 * boundary, the handler is the domain boundary.
 */

type RecallSettingsEnvelope = Record<string, unknown> & {
  type: string;
  request_id: string;
  runtime: AgentRuntimeScope;
};

/** Shared envelope check: discriminant, non-empty request id, agent scope. */
function hasRecallSettingsEnvelope(
  value: unknown,
  type: string,
): value is RecallSettingsEnvelope {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === type &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime)
  );
}

export function isRecallSettingsGetCommand(
  value: unknown,
): value is RecallSettingsGetCommand {
  return hasRecallSettingsEnvelope(value, "recall_settings_get");
}

export function isRecallSettingsSetCommand(
  value: unknown,
): value is RecallSettingsSetCommand {
  if (!hasRecallSettingsEnvelope(value, "recall_settings_set")) return false;
  // Present is required (an absent patch has no meaning); emptiness is not —
  // an empty patch is a no-op that answers with the current snapshot, which is
  // what an idempotent "apply this preset" call wants.
  return isObjectRecord(value.patch);
}
