import type { ContextPendingCommand } from "@/types/context-pending-protocol";
import { isObjectRecord } from "./protocol-validation";

/**
 * Runtime guard for the one P-02 command (M1, B-04a).
 *
 * Same shape as `compaction-protocol-inbound.ts`: accept `unknown`, check the
 * discriminant and every field the handler relies on, and narrow — no `as`
 * assertion, because a guard that trusts its input is not a guard (§7.1).
 * `protocol-inbound.ts` (pinned) adds this to the `parseServerMessage` OR-chain;
 * until B-08 wires it, only this module and its test call it.
 */

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isContextPendingCommand(
  value: unknown,
): value is ContextPendingCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "context_pending" &&
    isNonEmptyString(value.request_id) &&
    isNonEmptyString(value.conversation_id) &&
    // Required, not optional: the report is read from that agent's memory
    // repository, and letting the listener pick one would report another
    // agent's pending set as this conversation's.
    isNonEmptyString(value.agent_id) &&
    (value.full === undefined || typeof value.full === "boolean")
  );
}
