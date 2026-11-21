import {
  MESSAGE_SEARCH_MODES,
  type MessageSearchCommand,
  type MessageSearchMode,
  type MessageSearchRuntimeScope,
} from "@/types/message-search-protocol";
import { isObjectRecord } from "./protocol-validation";

/**
 * Runtime guard for `message_search` (P-10).
 *
 * The guard checks only what makes a frame *structurally* actionable: the
 * discriminant, a request id, a `query` string, and fields whose types the
 * handler would otherwise have to second-guess. Two deliberate non-checks:
 *
 * - **A missing `runtime.agent_id` is not a shape failure.** The handler has to
 *   answer `success: false` for an unscoped request (the security guard, §2.1 of
 *   the P-10 ruling), and a frame the guard rejects never reaches a handler:
 *   `parseServerMessage` returns `null` and the listener drops it silently. The
 *   scope check therefore lives in the handler, where a refusal can still be
 *   sent back.
 * - **`search_mode` is checked against the mode vocabulary, not against what the
 *   backend supports.** `vector`/`hybrid` are well-formed searches that the
 *   local backend refuses with its own message (`Use "fts"`); rejecting them
 *   here would replace that helpful error with a generic one. An *unknown* mode
 *   is a different thing and is rejected here.
 */
export function isMessageSearchCommand(
  value: unknown,
): value is MessageSearchCommand {
  if (!isObjectRecord(value)) return false;
  if (
    value.type !== "message_search" ||
    typeof value.request_id !== "string" ||
    value.request_id.length === 0 ||
    typeof value.query !== "string" ||
    !isMessageSearchRuntimeScope(value.runtime) ||
    !isOptionalMessageSearchMode(value.search_mode) ||
    !isOptionalNonEmptyString(value.conversation_id) ||
    !isOptionalIsoTimestamp(value.start_date) ||
    !isOptionalIsoTimestamp(value.end_date) ||
    !isOptionalLimit(value.limit) ||
    !isOptionalBoolean(value.all_agents)
  ) {
    return false;
  }
  return true;
}

/**
 * The runtime scope as this command accepts it.
 *
 * A missing or `null` `agent_id` passes: that is the case the handler refuses
 * with a reason. A *non-string* one does not — a number or an object is a
 * malformed frame, not an unscoped one, and letting it through would make the
 * handler's "unscoped" branch answer for a client bug.
 */
function isMessageSearchRuntimeScope(
  value: unknown,
): value is MessageSearchRuntimeScope {
  if (!isObjectRecord(value)) return false;
  const agentId = value.agent_id;
  if (
    agentId !== undefined &&
    agentId !== null &&
    (typeof agentId !== "string" || agentId.length === 0)
  ) {
    return false;
  }
  return (
    isOptionalNonEmptyString(value.conversation_id) &&
    isOptionalNonEmptyString(value.acting_user_id)
  );
}

function isOptionalMessageSearchMode(
  value: unknown,
): value is MessageSearchMode | undefined {
  if (value === undefined) return true;
  return (
    typeof value === "string" &&
    (MESSAGE_SEARCH_MODES as readonly string[]).includes(value)
  );
}

function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0);
}

/**
 * A limit is a non-negative safe integer.
 *
 * `0` passes on purpose: the backend answers `[]` for it, and that is a
 * meaningful request ("how many matched?" → "at least one, none returned").
 * Negative or fractional values are malformed rather than clamped, so a client
 * asking for `-1` gets a refusal instead of a silent `100`.
 */
function isOptionalLimit(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  );
}

function isOptionalIsoTimestamp(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" && !Number.isNaN(Date.parse(value)))
  );
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}
