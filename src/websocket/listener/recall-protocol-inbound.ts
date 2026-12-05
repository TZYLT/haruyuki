import type {
  RecallBuildCommand,
  RecallNowCommand,
} from "@/types/recall-protocol";
import { isAgentRuntimeScope, isObjectRecord } from "./protocol-validation";

/**
 * Shape guards for the passive-recall maintenance family.
 *
 * The guards are shape-only, like the other families: content rules a user
 * should hear about ("the query is empty") are answered by the handler with a
 * specific reason rather than dropped here as an unparseable frame. The one
 * exception is the timeout, which is bounded here because a negative or
 * fractional budget has no meaning to forward.
 */
function isOptionalTimeout(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  );
}

function hasRecallEnvelope(value: Record<string, unknown>): boolean {
  return (
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    isAgentRuntimeScope(value.runtime)
  );
}

export function isRecallBuildCommand(
  value: unknown,
): value is RecallBuildCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "recall_build" &&
    hasRecallEnvelope(value) &&
    isOptionalTimeout(value.timeout_ms)
  );
}

export function isRecallNowCommand(value: unknown): value is RecallNowCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "recall_now" &&
    hasRecallEnvelope(value) &&
    typeof value.query === "string" &&
    isOptionalTimeout(value.timeout_ms)
  );
}
