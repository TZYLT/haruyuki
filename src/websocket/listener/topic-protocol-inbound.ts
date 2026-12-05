import type {
  TopicIndexCommand,
  TopicListCommand,
  TopicMarkCommand,
} from "@/types/topic-protocol";
import { isObjectRecord } from "./protocol-validation";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Runtime guard for `topic_list`.
 *
 * The local backend is the only implementation, and it creates a conversation on
 * an unknown id inside `listTopics` — so the id has to be a real, non-empty
 * string before the handler is allowed to reach the read path at all.
 */
export function isTopicListCommand(value: unknown): value is TopicListCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "topic_list" &&
    isNonEmptyString(value.request_id) &&
    isNonEmptyString(value.conversation_id) &&
    (value.agent_id === undefined || isNonEmptyString(value.agent_id))
  );
}

/**
 * Runtime guard for `topic_mark`.
 *
 * The existence gate refuses an unknown id before `markTopic`, but the gate can
 * only refuse what it sees: an id that is not a non-empty string never reaches it,
 * and `title` is validated by the tool's own rules rather than here — this guard
 * checks the *shape* (the fields the handler dereferences), `validateTopicMarkArgs`
 * checks the *content*. A missing title is a shape failure: the handler must not
 * hand `undefined` to the validator and then call it a content error.
 */
export function isTopicMarkCommand(value: unknown): value is TopicMarkCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "topic_mark" &&
    isNonEmptyString(value.request_id) &&
    isNonEmptyString(value.conversation_id) &&
    isNonEmptyString(value.title) &&
    (value.agent_id === undefined || isNonEmptyString(value.agent_id)) &&
    (value.summary === undefined || typeof value.summary === "string")
  );
}

/**
 * Shape guard for `topic_index` (the agent-wide derived index read).
 *
 * Only the envelope and the *types* are checked here; ranges and the cursor are
 * the handler's business. A guard that rejected `limit: 0` would make the router
 * drop the frame unanswered, and a client would see a timeout instead of the
 * reason — the same boundary `recall_settings_set` draws.
 */
export function isTopicIndexCommand(
  value: unknown,
): value is TopicIndexCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "topic_index" &&
    isNonEmptyString(value.request_id) &&
    isNonEmptyString(value.agent_id) &&
    (value.keyword === undefined || typeof value.keyword === "string") &&
    (value.days === undefined || typeof value.days === "number") &&
    (value.limit === undefined || typeof value.limit === "number") &&
    (value.cursor === undefined || typeof value.cursor === "string")
  );
}
