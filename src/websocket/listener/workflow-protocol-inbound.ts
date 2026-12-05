import type { WorkflowExecutionsListCommand } from "@/types/workflow-protocol";
import { isAgentRuntimeScope } from "./protocol-validation";

/**
 * Shape-only guard for `workflow_executions_list`.
 *
 * The command is a scoped read with no body of its own: the runtime scope is
 * the whole payload, so an empty conversation id is refused here and the
 * handler never has to decide whether it means "default" or "everything".
 */
export function isWorkflowExecutionsListCommand(
  value: unknown,
): value is WorkflowExecutionsListCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === "workflow_executions_list" &&
    typeof candidate.request_id === "string" &&
    candidate.request_id.length > 0 &&
    isAgentRuntimeScope(candidate.runtime) &&
    candidate.runtime.conversation_id.length > 0
  );
}
