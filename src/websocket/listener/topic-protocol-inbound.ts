import type { TopicListCommand } from "@/types/topic-protocol";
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
