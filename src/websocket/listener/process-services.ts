import {
  getSubagents,
  subscribe as subscribeToSubagentState,
  subscribeToStreamEvents as subscribeToSubagentStreamEvents,
} from "@/agent/subagent-state";
import { stopScheduler as stopCronScheduler } from "@/cron/scheduler";
import type { TaskNotificationQueueItem } from "@/queue/queue-runtime";
import { subscribeToBackgroundProcessState } from "@/tools/impl/process_manager";
import {
  type AgentMessageDelivery,
  clearDeliveredAgentMessages,
  setAgentMessageDeliverer,
} from "@/utils/agent-message-delivery";
import { setMessageQueueAdder } from "@/utils/message-queue-bridge";
import { TO_SUBSCRIBERS } from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { isHiddenConversation } from "./hidden-conversation-guard";
import {
  emitDeviceStatusIfOpen,
  emitProtocolV2Message,
  emitStreamDelta,
  emitSubagentStateIfOpen,
} from "./protocol-outbound";
import { scheduleQueuePump } from "./queue";
import {
  clearRuntimeTimers,
  getActiveRuntime,
  getConversationRuntime,
} from "./runtime";
import type { ListenerTransport } from "./transport";
import { isListenerTransportOpen } from "./transport";
import type {
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "./types";

export function installProcessEventRouting(params: {
  runtime: ListenerRuntime;
  processTransport: ListenerTransport;
  opts: StartListenerOptions;
  processQueuedTurn: ProcessQueuedTurn;
}): void {
  const { runtime, processTransport, opts, processQueuedTurn } = params;
  runtime._unsubscribeSubagentState?.();
  runtime._unsubscribeSubagentState = subscribeToSubagentState(() => {
    if (runtime.conversationRuntimes.size === 0) {
      emitSubagentStateIfOpen(runtime);
      return;
    }
    for (const conversationRuntime of runtime.conversationRuntimes.values()) {
      emitSubagentStateIfOpen(runtime, {
        agent_id: conversationRuntime.agentId,
        conversation_id: conversationRuntime.conversationId,
      });
    }
  });

  runtime._unsubscribeSubagentStreamEvents?.();
  runtime._unsubscribeSubagentStreamEvents = subscribeToSubagentStreamEvents(
    (subagentId, event) => {
      if (!isListenerTransportOpen(processTransport)) return;
      const subagent = getSubagents().find((entry) => entry.id === subagentId);
      if (event.type === "memory_updated") {
        if (subagent?.parentAgentId) {
          emitProtocolV2Message(
            processTransport,
            runtime,
            event,
            {
              agent_id: subagent.parentAgentId,
              conversation_id: subagent.parentConversationId ?? "default",
            },
            TO_SUBSCRIBERS,
          );
        }
        return;
      }
      if (subagent?.silent === true) return;

      emitStreamDelta(
        processTransport,
        runtime,
        event as unknown as import("@/types/protocol_v2").StreamDelta,
        subagent?.parentAgentId
          ? {
              agent_id: subagent.parentAgentId,
              conversation_id: subagent.parentConversationId ?? "default",
            }
          : undefined,
        subagentId,
      );
    },
  );

  runtime._unsubscribeBackgroundProcessState?.();
  runtime._unsubscribeBackgroundProcessState =
    subscribeToBackgroundProcessState((scope) => {
      if (scope) {
        emitDeviceStatusIfOpen(runtime, {
          agent_id: scope.agentId,
          conversation_id: scope.conversationId,
        });
        return;
      }
      if (runtime.conversationRuntimes.size === 0) {
        emitDeviceStatusIfOpen(runtime);
        return;
      }
      for (const conversationRuntime of runtime.conversationRuntimes.values()) {
        emitDeviceStatusIfOpen(runtime, {
          agent_id: conversationRuntime.agentId,
          conversation_id: conversationRuntime.conversationId,
        });
      }
    });

  setMessageQueueAdder((queuedMessage) => {
    if (!queuedMessage.agentId || !queuedMessage.conversationId) return;
    const targetRuntime = getOrCreateScopedRuntime(
      runtime,
      queuedMessage.agentId,
      queuedMessage.conversationId,
    );
    if (!targetRuntime?.queueRuntime) return;

    targetRuntime.queueRuntime.enqueue({
      kind: "task_notification",
      source: "task_notification",
      text: queuedMessage.text,
      content: queuedMessage.content,
      agentId: queuedMessage.agentId ?? targetRuntime.agentId ?? undefined,
      conversationId:
        queuedMessage.conversationId ?? targetRuntime.conversationId,
    } as Omit<
      import("@/queue/queue-runtime").TaskNotificationQueueItem,
      "id" | "enqueuedAt"
    >);
    scheduleQueuePump(targetRuntime, processTransport, opts, processQueuedTurn);
  });

  // Channel A for `SendAgentMessage` (U-22): a target that already has a
  // conversation runtime in *this* listener gets its message queued for a turn.
  // No runtime means `unavailable` — a message must never bring a runtime (and
  // therefore a conversation) into existence, and a hidden conversation is
  // `refused` rather than `unavailable`: the notes queue is agent-scoped, so
  // falling back to it would deliver into a hidden thread's agent anyway.
  setAgentMessageDeliverer(async (message) => {
    if (
      message.conversationId !== undefined &&
      (await isHiddenConversation(message.conversationId))
    ) {
      return "refused";
    }
    const targetRuntime = getConversationRuntime(
      runtime,
      message.agentId,
      message.conversationId,
    );
    if (!targetRuntime?.queueRuntime) return "unavailable";
    const queuedMessage: Omit<TaskNotificationQueueItem, "id" | "enqueuedAt"> =
      {
        kind: "task_notification",
        source: "task_notification",
        text: formatAgentMessageTurn(message),
        agentId: message.agentId,
        conversationId: targetRuntime.conversationId,
      };
    targetRuntime.queueRuntime.enqueue(queuedMessage);
    scheduleQueuePump(targetRuntime, processTransport, opts, processQueuedTurn);
    return "delivered";
  });
}

/**
 * The queued turn's text. Raw body alone would read as a user message, so the
 * sender is named and the target is told how to answer.
 */
function formatAgentMessageTurn(message: AgentMessageDelivery): string {
  return `Message from agent ${message.fromAgentId} (another agent, not the user). Reply with SendAgentMessage if the sender needs an answer.\n\n${message.text}`;
}

export function clearProcessServices(runtime: ListenerRuntime): void {
  runtime._unsubscribeSubagentState?.();
  runtime._unsubscribeSubagentState = undefined;
  runtime._unsubscribeSubagentStreamEvents?.();
  runtime._unsubscribeSubagentStreamEvents = undefined;
  runtime._unsubscribeBackgroundProcessState?.();
  runtime._unsubscribeBackgroundProcessState = undefined;
  setMessageQueueAdder(null);
  setAgentMessageDeliverer(null);
  // The remembered send keys describe a listener that is no longer running: a
  // fresh one has delivered nothing, so a send must not be mistaken for a retry.
  clearDeliveredAgentMessages();
  stopCronScheduler();
  clearRuntimeTimers(runtime);
  runtime.processServicesStarted = false;
}

export function invalidateProcessServices(runtime: ListenerRuntime): void {
  runtime.processServicesGeneration += 1;
  clearProcessServices(runtime);
}

export async function waitForProcessServicesSlot(
  runtime: ListenerRuntime,
  connectionId: string,
): Promise<boolean> {
  const initiatingConnection = runtime.connections.get(connectionId);
  const canInitiate = () =>
    !initiatingConnection ||
    (runtime.connections.get(connectionId) === initiatingConnection &&
      !initiatingConnection.cancellation.signal.aborted);

  while (runtime.processServicesReady) {
    const pending = runtime.processServicesReady;
    const pendingGeneration = runtime.processServicesReadyGeneration;
    try {
      await pending;
    } catch (error) {
      if (pendingGeneration === runtime.processServicesGeneration) throw error;
    }
    if (runtime.processServicesStarted) return false;
    if (
      runtime !== getActiveRuntime() ||
      runtime.intentionallyClosed ||
      !canInitiate()
    ) {
      return false;
    }
  }
  return canInitiate();
}
