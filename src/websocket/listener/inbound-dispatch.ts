import type { InputCreateMessagePayload } from "@/types/protocol_v2";
import type { ConversationRuntimeScope } from "@/types/runtime-scope";
import { getOrCreateProcessTransport } from "./connection";
import {
  HIDDEN_CONVERSATION_READ_ONLY,
  isHiddenConversation,
} from "./hidden-conversation-guard";
import {
  enqueueInboundUserMessageWithReason,
  getInboundClientMessageId,
} from "./inbound-queue";
import { persistInboundInput } from "./input-disposition";
import {
  recordListenerInboundUserMessages,
  scheduleQueuePump,
  shouldQueueInboundMessage,
} from "./queue";
import { emitLoopErrorNotice } from "./recoverable-notices";
import {
  emitListenerStatus,
  evictConversationRuntimeIfIdle,
  getActiveRuntime,
} from "./runtime";
import type { ListenerTransport } from "./transport";
import type { handleIncomingMessage } from "./turn";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerConnectionId,
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "./types";

const MAX_ACCEPTED_INPUT_DISPOSITIONS = 4096;

export function createIncomingMessage(
  scope: ConversationRuntimeScope,
  payload: InputCreateMessagePayload,
  connectionId?: ListenerConnectionId,
): IncomingMessage {
  return {
    type: "message",
    connectionId,
    ...(scope.agent_id ? { agentId: scope.agent_id } : {}),
    conversationId: scope.conversation_id,
    clientToolAllowlist: payload.client_tool_allowlist,
    clientToolset: payload.client_toolset,
    clientPreferences: payload.client_preferences,
    externalToolScopeIds: payload.external_tool_scope_ids,
    excludeInteractiveTools: payload.exclude_interactive_tools,
    responseFormat: payload.response_format,
    imageFailureMode: payload.image_failure_mode,
    messages: payload.messages,
  };
}

export function getAcceptedInputDisposition(
  runtime: ConversationRuntime,
  clientMessageId: string | undefined,
): "started" | "queued" | undefined {
  if (!clientMessageId) return undefined;
  const disposition = runtime.acceptedInputDispositions.get(clientMessageId);
  if (!disposition) return undefined;
  runtime.acceptedInputDispositions.delete(clientMessageId);
  runtime.acceptedInputDispositions.set(clientMessageId, disposition);
  return disposition;
}

export function rememberAcceptedInputDisposition(
  runtime: ConversationRuntime,
  clientMessageId: string | undefined,
  disposition: "started" | "queued",
): void {
  if (!clientMessageId) return;
  runtime.acceptedInputDispositions.delete(clientMessageId);
  runtime.acceptedInputDispositions.set(clientMessageId, disposition);
  if (
    runtime.acceptedInputDispositions.size > MAX_ACCEPTED_INPUT_DISPOSITIONS
  ) {
    const oldest = runtime.acceptedInputDispositions.keys().next().value;
    if (oldest) runtime.acceptedInputDispositions.delete(oldest);
  }
}

export function dispatchInboundMessageWhenReady(params: {
  listener: ListenerRuntime;
  runtime: ConversationRuntime;
  incoming: IncomingMessage;
  socket: ListenerTransport;
  options: StartListenerOptions;
  processQueuedTurn: ProcessQueuedTurn;
  processIncomingMessage: typeof handleIncomingMessage;
  trackListenerError: (
    errorType: string,
    error: unknown,
    context: string,
  ) => void;
  onInputAccepted?: (result: {
    accepted: boolean;
    disposition?: "started" | "queued";
    /** Why the input was refused; omitted on success (`docs/51-6` §3.4). */
    error?: string;
  }) => void;
}): void {
  const {
    listener,
    runtime,
    incoming,
    socket,
    options,
    processQueuedTurn,
    processIncomingMessage,
    trackListenerError,
    onInputAccepted,
  } = params;
  const clientMessageId = getInboundClientMessageId(incoming);
  let inputAcknowledged = false;
  const acknowledgeInput = (result: {
    accepted: boolean;
    disposition?: "started" | "queued";
    error?: string;
  }): void => {
    if (inputAcknowledged) return;
    inputAcknowledged = true;
    onInputAccepted?.(result);
  };

  // The chained work below uses this exact runtime object. Reserve it so a
  // preceding turn's post-cleanup eviction cannot unregister it first; a
  // detached runtime projects WAITING_ON_INPUT for its whole turn.
  runtime.pendingInboundDispatches += 1;
  runtime.messageQueue = runtime.messageQueue
    .then(async () => {
      if (listener !== getActiveRuntime() || listener.intentionallyClosed) {
        acknowledgeInput({ accepted: false });
        return;
      }
      // F-01/D-9: a hidden conversation is read-only. Refuse before the input
      // is acknowledged, queued, or handed to a turn — the router's own guard
      // covers the protocol entry; this one covers callers that reach the
      // dispatch directly.
      if (
        incoming.conversationId &&
        (await isHiddenConversation(incoming.conversationId))
      ) {
        emitLoopErrorNotice(socket, listener, {
          message: HIDDEN_CONVERSATION_READ_ONLY,
          stopReason: "error",
          isTerminal: false,
          ...(incoming.agentId ? { agentId: incoming.agentId } : {}),
          conversationId: incoming.conversationId,
        });
        acknowledgeInput({ accepted: false });
        return;
      }
      const acceptedDisposition = getAcceptedInputDisposition(
        runtime,
        clientMessageId,
      );
      if (acceptedDisposition) {
        acknowledgeInput({ accepted: true, disposition: acceptedDisposition });
        return;
      }
      // Every content-bearing inbound payload is queued, so one pump owns turn
      // ordering for WebSocket, app-server and HTTP callers. The direct
      // handoff below stays for non-content payloads (approval responses).
      if (shouldQueueInboundMessage(incoming)) {
        // `docs/51-6` §3.1 invariant A: the ledger entry lands before the ack.
        // The queue's batchId does not exist yet here, so the idempotency key
        // is `(conversationId, clientMessageId)`; when the client sent none we
        // mint one and hand the same value to the queue, which lets the
        // dequeue cleanup address this entry.
        const dispositionKey =
          clientMessageId ?? `cm-submit-${crypto.randomUUID()}`;
        const persisted = await persistInboundInput(incoming, {
          idempotencyKey: dispositionKey,
        });
        if (!persisted.ok) {
          acknowledgeInput({ accepted: false, error: persisted.reason });
          return;
        }
        acknowledgeInput({ accepted: true, disposition: "queued" });
        const enqueued = enqueueInboundUserMessageWithReason(
          runtime,
          incoming,
          dispositionKey,
        );
        if (!enqueued.ok) {
          // Invariant B: keep the entry so startup replay retries the enqueue.
          // The ack already said `queued`, and it must not be retracted — the
          // message is accepted and on disk (`docs/51-6` §3.3).
          trackListenerError(
            "listener_state_enqueue_failed",
            new Error(enqueued.reason),
            "listener_inbound_dispatch",
          );
          return;
        }
        rememberAcceptedInputDisposition(runtime, clientMessageId, "queued");
        scheduleQueuePump(runtime, socket, options, processQueuedTurn);
        return;
      }

      emitListenerStatus(
        listener,
        options.onStatusChange,
        options.connectionId,
      );
      rememberAcceptedInputDisposition(runtime, clientMessageId, "started");
      acknowledgeInput({ accepted: true, disposition: "started" });
      // F-03 §5.5.2: this direct turn is a user submission. Count it before the
      // turn runs so the post-turn trigger sees it.
      await recordListenerInboundUserMessages(runtime, incoming);
      await processIncomingMessage(
        incoming,
        getOrCreateProcessTransport(listener),
        runtime,
        options.onStatusChange,
        options.connectionId,
      );
      emitListenerStatus(
        listener,
        options.onStatusChange,
        options.connectionId,
      );
      if (
        runtime.queueRuntime.length > 0 ||
        runtime.queuePumpScheduled ||
        runtime.queuePumpActive
      ) {
        scheduleQueuePump(runtime, socket, options, processQueuedTurn);
      }
    })
    .catch((error: unknown) => {
      acknowledgeInput({ accepted: false });
      trackListenerError(
        "listener_queued_input_failed",
        error,
        "listener_message_queue",
      );
      if (process.env.DEBUG) {
        console.error("[Listen] Error handling queued input:", error);
      }
      emitListenerStatus(
        listener,
        options.onStatusChange,
        options.connectionId,
      );
      scheduleQueuePump(runtime, socket, options, processQueuedTurn);
    })
    .finally(() => {
      runtime.pendingInboundDispatches -= 1;
      evictConversationRuntimeIfIdle(runtime);
    });
}
