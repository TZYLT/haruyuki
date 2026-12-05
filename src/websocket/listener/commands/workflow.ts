import type WebSocket from "ws";
import {
  listWorkflowExecutions,
  WORKFLOW_FINISHED_RUN_RETENTION_MS,
  type WorkflowExecutionScope,
  type WorkflowExecutionSnapshot,
} from "@/tools/workflow/execution-registry";
import type {
  WorkflowAgentWire,
  WorkflowExecutionsListCommand,
  WorkflowExecutionsListResponseMessage,
  WorkflowExecutionWire,
  WorkflowPhaseWire,
} from "@/types/workflow-protocol";
import { getErrorMessage } from "@/utils/error";
import { isWorkflowExecutionsListCommand } from "@/websocket/listener/workflow-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * Read-only workflow run listing for app-server clients.
 *
 * The TUI's `/workflows` reads `listWorkflowExecutions()` in-process; a desktop
 * client has no such access. This module is the read side only: it projects the
 * registry's snapshot onto the wire, filtered to the requesting conversation.
 * Nothing here starts, stops or forgets a run — the registry's own retention
 * decides how long a finished run stays visible, and `retention_ms` states that
 * bound so a client can distinguish an aged-out run from one that never ran.
 */
export type WorkflowProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

function agentWire(
  agent: WorkflowExecutionSnapshot["phases"][number]["agents"][number],
): WorkflowAgentWire {
  return {
    call_index: agent.callIndex,
    label: agent.label,
    phase: agent.phase,
    status: agent.status,
    ...(agent.detail === undefined ? {} : { detail: agent.detail }),
    ...(agent.durationMs === undefined
      ? {}
      : { duration_ms: agent.durationMs }),
    ...(agent.totalTokens === undefined
      ? {}
      : { total_tokens: agent.totalTokens }),
  };
}

/** Project one registry snapshot onto the wire shape. */
export function toWorkflowExecutionWire(
  execution: WorkflowExecutionSnapshot,
): WorkflowExecutionWire {
  const phases: WorkflowPhaseWire[] = execution.phases.map((phase) => ({
    title: phase.title,
    agents: phase.agents.map(agentWire),
  }));
  return {
    task_id: execution.taskId,
    name: execution.name,
    description: execution.description,
    status: execution.status,
    started_at_ms: execution.startedAt,
    finished_at_ms: execution.finishedAt ?? null,
    duration_ms: execution.durationMs,
    agents_total: execution.agentsTotal,
    agents_done: execution.agentsDone,
    agents_failed: execution.agentsFailed,
    agents_running: execution.agentsRunning,
    total_tokens: execution.totalTokens,
    execution_dir: execution.executionDir,
    output_file: execution.outputFile,
    error: execution.error ?? null,
    phases,
    logs: [...execution.logs],
  };
}

/**
 * Answer `workflow_executions_list`.
 *
 * `list` is the registry read, injectable so the failure shape can be pinned:
 * a registry read that throws must answer `success: false` with empty `runs`
 * and the engine's error, not an empty list that reads as "nothing ran".
 */
export async function handleWorkflowExecutionsListCommand(
  command: WorkflowExecutionsListCommand,
  safeSocketSend: SafeSocketSend,
  socket: WebSocket,
  list: (
    scope: WorkflowExecutionScope,
  ) => WorkflowExecutionSnapshot[] = listWorkflowExecutions,
): Promise<void> {
  const scope: WorkflowExecutionScope = {
    agentId: command.runtime.agent_id,
    conversationId: command.runtime.conversation_id,
  };
  try {
    const runs = list(scope).map(toWorkflowExecutionWire);
    const response: WorkflowExecutionsListResponseMessage = {
      type: "workflow_executions_list_response",
      request_id: command.request_id,
      success: true,
      runs,
      retention_ms: WORKFLOW_FINISHED_RUN_RETENTION_MS,
    };
    safeSocketSend(
      socket,
      response,
      "listener_workflow_send_failed",
      "listener_workflow_protocol",
    );
  } catch (error) {
    const response: WorkflowExecutionsListResponseMessage = {
      type: "workflow_executions_list_response",
      request_id: command.request_id,
      success: false,
      runs: [],
      retention_ms: WORKFLOW_FINISHED_RUN_RETENTION_MS,
      error: getErrorMessage(error),
    };
    safeSocketSend(
      socket,
      response,
      "listener_workflow_send_failed",
      "listener_workflow_protocol",
    );
  }
}

/**
 * Dispatch the workflow family. Returns `false` for every other command so the
 * listener's chain can offer it to the next family.
 */
export function handleWorkflowProtocolCommand(
  parsed: unknown,
  context: WorkflowProtocolCommandContext,
): boolean {
  const { socket, safeSocketSend, runDetachedListenerTask } = context;
  if (!isWorkflowExecutionsListCommand(parsed)) return false;

  const command = parsed;
  runDetachedListenerTask("workflow_protocol_command", async () => {
    await handleWorkflowExecutionsListCommand(command, safeSocketSend, socket);
  });
  return true;
}
