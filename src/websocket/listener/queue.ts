import type { AttributedMessageCreate } from "@/agent/message-attribution";
import { recordReflectionUserMessage } from "@/cli/helpers/reflection-transcript";
import type {
  DequeuedBatch,
  QueueBlockedReason,
  QueueItem,
} from "@/queue/queue-runtime";
import { isCoalescable } from "@/queue/queue-runtime";
import { buildTaskNotificationContent } from "@/queue/turn-queue-runtime";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import {
  getStoredClientPreferences,
  normalizeClientPreferences,
} from "@/tools/client-preferences";
import { debugWarn } from "@/utils/debug";
import { getListenerBlockedReason } from "@/websocket/helpers/listener-queue-adapter";
import {
  getOrCreateProcessTransport,
  getSubscribedListenerConnections,
} from "./connection";
import { getInboundImageFailureMode } from "./image-policy";
import { getInboundClientMessageIds } from "./inbound-queue";
import { forgetInboundInput } from "./input-disposition";
import {
  emitDequeuedUserMessage,
  emitLoopStatusUpdate,
  emitQueueUpdate,
} from "./protocol-outbound";
import {
  emitListenerStatus,
  evictConversationRuntimeIfIdle,
  getActiveRuntime,
  getListenerStatus,
  getPendingControlRequestCount,
} from "./runtime";
import { resolveRuntimeScope } from "./scope";
import { isListenerTransportOpen, type ListenerTransport } from "./transport";
import type {
  ConversationRuntime,
  IncomingMessage,
  StartListenerOptions,
} from "./types";

export function getQueueItemScope(item?: QueueItem | null): {
  agent_id?: string;
  conversation_id?: string;
} {
  if (!item) {
    return {};
  }
  return {
    agent_id: item.agentId,
    conversation_id: item.conversationId,
  };
}

/**
 * F-03 §5.5.2 counter, listener path: one count per submitted user message.
 *
 * Queued batches carry the real user submissions as `message` items; the other
 * kinds (`task_notification`, `cron_prompt`, `mod_continue`) are automated and
 * never count. Best-effort: a counter write must never block a turn.
 */
export async function recordListenerQueuedUserMessages(
  runtime: ConversationRuntime,
  batch: DequeuedBatch,
): Promise<void> {
  const agentId = runtime.agentId;
  const conversationId = runtime.conversationId;
  if (!agentId || !conversationId) {
    return;
  }
  const count = batch.items.filter((item) => item.kind === "message").length;
  if (count === 0) {
    return;
  }
  try {
    await recordReflectionUserMessage(agentId, conversationId, count);
  } catch (error) {
    debugWarn(
      "memory",
      `Failed to record reflection user message: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * The direct (idle) inbound path does not pass through the queue, so it counts
 * here. A payload with no user content (no messages) is not a submission.
 */
export function countInboundUserMessages(incoming: IncomingMessage): number {
  return incoming.messages.filter((message) => "content" in message).length;
}

/** Counter write for one direct inbound payload; best-effort like the queued one. */
export async function recordListenerInboundUserMessages(
  runtime: ConversationRuntime,
  incoming: IncomingMessage,
): Promise<void> {
  const agentId = runtime.agentId;
  const conversationId = runtime.conversationId;
  const count = countInboundUserMessages(incoming);
  if (!agentId || !conversationId || count === 0) {
    return;
  }
  try {
    await recordReflectionUserMessage(agentId, conversationId, count);
  } catch (error) {
    debugWarn(
      "memory",
      `Failed to record reflection user message: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function getQueueItemsScope(items: QueueItem[]): {
  agent_id?: string;
  conversation_id?: string;
} {
  const first = items[0];
  if (!first) {
    return {};
  }
  const sameScope = items.every(
    (item) =>
      (item.agentId ?? null) === (first.agentId ?? null) &&
      (item.conversationId ?? null) === (first.conversationId ?? null),
  );
  return sameScope ? getQueueItemScope(first) : {};
}

function hasSameQueueScope(a: QueueItem, b: QueueItem): boolean {
  return (
    (a.agentId ?? null) === (b.agentId ?? null) &&
    (a.conversationId ?? null) === (b.conversationId ?? null)
  );
}

function externalToolScopeSelection(message?: IncomingMessage): string {
  return JSON.stringify(message?.externalToolScopeIds ?? []);
}

function buildQueuedTurnMessage(
  runtime: ConversationRuntime,
  batch: DequeuedBatch,
): IncomingMessage | null {
  let template: IncomingMessage | undefined;
  const messages: IncomingMessage["messages"] = [];
  for (const item of batch.items) {
    const incoming = runtime.queuedMessagesByItemId.get(item.id);
    if (item.kind === "message" && incoming) {
      template ??= incoming;
      messages.push(...incoming.messages);
    } else if (item.kind === "message") {
      messages.push({ role: "user", content: item.content });
    } else if (isCoalescable(item.kind) && "text" in item) {
      messages.push({
        role: "user",
        content:
          item.kind === "task_notification"
            ? buildTaskNotificationContent(item)
            : item.text,
        otid: crypto.randomUUID(),
        attribution: {},
      } satisfies AttributedMessageCreate);
    }
    runtime.queuedMessagesByItemId.delete(item.id);
  }
  if (messages.length === 0) return null;
  const scopeItem = batch.items[0];
  return {
    type: "message",
    agentId: scopeItem?.agentId ?? runtime.agentId ?? undefined,
    conversationId: scopeItem?.conversationId ?? runtime.conversationId,
    ...template,
    // F-06: a batch with no user submission (`message` item) is a scheduler /
    // task-notification / mod-continue turn. It must not stamp the dream clock.
    automatedTurn: !batch.items.some((item) => item.kind === "message"),
    messages,
  };
}

function getDequeuedClientMessageIds(
  runtime: ConversationRuntime,
  batch: DequeuedBatch,
): string[] {
  const clientMessageIds = new Set<string>();
  for (const item of batch.items) {
    const queuedMessage = runtime.queuedMessagesByItemId.get(item.id);
    const inboundClientMessageIds = queuedMessage
      ? getInboundClientMessageIds(queuedMessage)
      : [];
    for (const clientMessageId of inboundClientMessageIds.length > 0
      ? inboundClientMessageIds
      : item.clientMessageId
        ? [item.clientMessageId]
        : []) {
      clientMessageIds.add(clientMessageId);
    }
  }
  return [...clientMessageIds];
}

export function shouldQueueInboundMessage(parsed: IncomingMessage): boolean {
  return parsed.messages.some((payload) => "content" in payload);
}

/**
 * Retire the `input-disposition.json` entries a just-consumed batch owns.
 *
 * Fire-and-forget: the pump must not wait on the ledger, and a slow disk must
 * not delay the turn it just dequeued. A failure only costs a redundant replay
 * attempt on the next start, which the idempotency key then absorbs.
 */
function forgetConsumedInputDisposition(
  runtime: ConversationRuntime,
  conversationId: string | undefined,
  batch: DequeuedBatch,
): void {
  const scopeConversationId =
    conversationId || runtime.conversationId || "default";
  const clientMessageIds =
    runtime.dequeuedClientMessageIdsByBatchId.get(batch.batchId) ?? [];
  for (const clientMessageId of clientMessageIds) {
    void forgetInboundInput(scopeConversationId, clientMessageId).catch(
      (error: unknown) => {
        debugWarn(
          "Listen",
          `Failed to forget consumed input disposition: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      },
    );
  }
}

export function consumeQueuedTurn(runtime: ConversationRuntime): {
  dequeuedBatch: DequeuedBatch;
  queuedTurn: IncomingMessage;
} | null {
  const queuedItems = runtime.queueRuntime.peekReady();
  const firstQueuedItem = queuedItems[0];
  if (!firstQueuedItem || !isCoalescable(firstQueuedItem.kind)) {
    return null;
  }

  let queueLen = 0;
  let hasMessage = false;
  let hasTaskNotification = false;
  let hasCronPrompt = false;
  let hasModContinue = false;
  let batchConnectionId: string | undefined;
  let batchImageFailureMode: "strict" | "drop" | null = null;
  let batchPreferences = JSON.stringify(
    getStoredClientPreferences(runtime.agentId, runtime.conversationId),
  );
  let batchExternalToolScopes: string | null = null;
  const isNoCoalesce = (candidate: (typeof queuedItems)[number]): boolean =>
    candidate.kind === "message" && candidate.noCoalesce === true;
  for (const item of queuedItems) {
    if (
      !isCoalescable(item.kind) ||
      !hasSameQueueScope(firstQueuedItem, item)
    ) {
      break;
    }
    const incoming = runtime.queuedMessagesByItemId.get(item.id);
    if (item.kind === "message") {
      const externalToolScopes = externalToolScopeSelection(incoming);
      if (
        batchExternalToolScopes !== null &&
        externalToolScopes !== batchExternalToolScopes
      ) {
        break;
      }
      batchExternalToolScopes = externalToolScopes;
    }
    if (incoming?.clientPreferences !== undefined) {
      const preferences = JSON.stringify(
        normalizeClientPreferences(incoming.clientPreferences),
      );
      // A changed selection starts a new turn; identical UI snapshots can steer it.
      if (
        preferences !== batchPreferences &&
        (queueLen > 0 || runtime.turnLifecycle.kind !== "idle")
      )
        break;
      batchPreferences = preferences;
    }
    // noCoalesce items run as single-item batches: one never joins an
    // existing batch, and nothing joins a batch it started.
    if (queueLen > 0 && (isNoCoalesce(item) || isNoCoalesce(firstQueuedItem))) {
      break;
    }

    if (item.kind === "message") {
      const itemConnectionId = runtime.queuedMessagesByItemId.get(
        item.id,
      )?.connectionId;
      if (
        batchConnectionId !== undefined &&
        itemConnectionId !== undefined &&
        itemConnectionId !== batchConnectionId
      ) {
        break;
      }
      batchConnectionId ??= itemConnectionId;
      const itemImageFailureMode = getInboundImageFailureMode(
        runtime.queuedMessagesByItemId.get(item.id),
      );
      if (
        batchImageFailureMode !== null &&
        itemImageFailureMode !== batchImageFailureMode
      ) {
        break;
      }
      batchImageFailureMode = itemImageFailureMode;
    }

    queueLen += 1;
    if (item.kind === "message") {
      hasMessage = true;
    }
    if (item.kind === "task_notification") {
      hasTaskNotification = true;
    }
    if (item.kind === "cron_prompt") {
      hasCronPrompt = true;
    }
    if (item.kind === "mod_continue") {
      hasModContinue = true;
    }
  }

  if (
    (!hasMessage &&
      !hasTaskNotification &&
      !hasCronPrompt &&
      !hasModContinue) ||
    queueLen === 0
  ) {
    return null;
  }

  const dequeuedBatch = runtime.queueRuntime.consumeItems(queueLen);
  if (!dequeuedBatch) {
    return null;
  }

  const clientMessageIds = getDequeuedClientMessageIds(runtime, dequeuedBatch);
  const queuedTurn = buildQueuedTurnMessage(runtime, dequeuedBatch);
  if (!queuedTurn) {
    return null;
  }
  if (clientMessageIds.length > 0) {
    runtime.dequeuedClientMessageIdsByBatchId.set(
      dequeuedBatch.batchId,
      clientMessageIds,
    );
  }

  // The ledger exists to replay input the queue had not consumed yet. Now that
  // a turn owns this batch, drop its entries so a restart cannot enqueue the
  // same messages a second time (`docs/51-6` §3.1). This lives in the consume
  // rather than in the pump because `recovery.ts`, `send.ts` and
  // `turn-approval.ts` dequeue continuation batches through this function
  // without ever entering `drainQueuedMessages`; leaving those entries behind
  // turns a normal turn into a duplicate on the next start.
  forgetConsumedInputDisposition(
    runtime,
    queuedTurn.conversationId,
    dequeuedBatch,
  );

  return {
    dequeuedBatch,
    queuedTurn,
  };
}

function computeListenerQueueBlockedReason(
  runtime: ConversationRuntime,
): QueueBlockedReason | null {
  const activeScope = resolveRuntimeScope(runtime.listener, {
    agent_id: runtime.agentId,
    conversation_id: runtime.conversationId,
  });
  return getListenerBlockedReason(
    runtime.turnLifecycle.snapshot(),
    activeScope
      ? getPendingControlRequestCount(runtime.listener, activeScope)
      : 0,
  );
}

/**
 * Turn-boundary status re-emit (LET-11174). Queue frames are emitted only on
 * change and loop frames only on transition, so one lost frame leaves
 * downstream status consumers stale until the next change happens to land.
 * Re-sending the full snapshot at turn start and turn end bounds any silent
 * frame loss to a single turn. Both frames coalesce as status-class snapshots
 * on the outbound wire, so unchanged re-emits cost at most one extra frame
 * each per boundary.
 */
function emitTurnBoundaryStatus(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
): void {
  if (!isListenerTransportOpen(socket)) {
    return;
  }
  const scope = {
    agent_id: runtime.agentId,
    conversation_id: runtime.conversationId,
  };
  emitQueueUpdate(socket, runtime, scope);
  emitLoopStatusUpdate(socket, runtime, scope);
}

function resolveQueuePumpTransport(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
): ListenerTransport | null {
  const first = runtime.queueRuntime.peekReady()[0];
  if (
    first?.kind === "message" &&
    first.noCoalesce === true &&
    runtime.queuedMessagesByItemId.get(first.id)?.processOwnedTurn === true
  ) {
    // An HTTP request owns this single-item turn's output through in-process
    // observers. It needs neither an open socket nor a subscribed recipient.
    // noCoalesce ensures this cannot also admit a WebSocket-owned message.
    return getOrCreateProcessTransport(runtime.listener);
  }
  // A scheduled pump may outlive the socket that accepted its input. Route
  // through the process transport once connections are tracked so a reconnect
  // can replace the writer without replacing the queue's single pump.
  if (
    runtime.listener.connections.size > 0 ||
    runtime.listener.processTransport !== null
  ) {
    const transport = getOrCreateProcessTransport(runtime.listener);
    if (!isListenerTransportOpen(transport)) return null;
    // ProcessRuntimeTransport.isOpen() only means *some* connection is open.
    // Queued input for this scope must have a live recipient before dequeue;
    // otherwise its user echo and status are silently dropped. Local channel
    // listeners intentionally execute without a remote subscriber.
    const localConnection = [...runtime.listener.connections.values()].some(
      (connection) =>
        connection.initialized &&
        "kind" in connection.writer &&
        connection.writer.kind === "local" &&
        isListenerTransportOpen(connection.writer),
    );
    if (
      !localConnection &&
      getSubscribedListenerConnections(runtime.listener, {
        agent_id: runtime.agentId,
        conversation_id: runtime.conversationId,
      }).length === 0
    ) {
      return null;
    }
    return transport;
  }
  // Untracked test/legacy transports have no process connection to follow.
  return isListenerTransportOpen(socket) ? socket : null;
}

async function drainQueuedMessages(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  opts: StartListenerOptions,
  processQueuedTurn: (
    queuedTurn: IncomingMessage,
    dequeuedBatch: DequeuedBatch,
  ) => Promise<void>,
): Promise<void> {
  if (runtime.queuePumpActive) {
    return;
  }

  runtime.queuePumpActive = true;
  try {
    while (true) {
      if (
        runtime.listener !== getActiveRuntime() ||
        runtime.listener.intentionallyClosed
      ) {
        return;
      }

      // Do not consume a batch without a live delivery path. On reconnect,
      // the next iteration picks up the replacement writer automatically.
      const turnTransport = resolveQueuePumpTransport(runtime, socket);
      if (!turnTransport) return;

      const blockedReason = computeListenerQueueBlockedReason(runtime);
      if (blockedReason) {
        runtime.queueRuntime.tryDequeue(blockedReason);
        return;
      }

      if (runtime.queueRuntime.readyLength === 0) {
        // Only interrupt-parked user messages remain: report it once and wait
        // for resume_queue or the next inbound message.
        if (runtime.queueRuntime.length > 0) {
          runtime.queueRuntime.tryDequeue("paused_by_user");
        }
        return;
      }

      const consumedQueuedTurn = consumeQueuedTurn(runtime);
      if (!consumedQueuedTurn) {
        return;
      }

      const { dequeuedBatch, queuedTurn } = consumedQueuedTurn;
      // The counter write is best-effort and must not hold the pump: the first
      // write in a process creates the transcript directory and takes a file
      // lock (~180ms measured), which is enough to delay the next queued turn
      // and to break the queue-handoff timing contract. The turn that is about
      // to start runs for far longer than the write, so the count still lands
      // before `end_turn` evaluates the trigger.
      void recordListenerQueuedUserMessages(runtime, dequeuedBatch);
      emitDequeuedUserMessage(
        turnTransport,
        runtime,
        queuedTurn,
        dequeuedBatch,
      );
      // Turn start boundary: unconditional snapshot even when nothing changed.
      emitTurnBoundaryStatus(runtime, turnTransport);

      const preTurnStatus =
        getListenerStatus(runtime.listener) === "processing"
          ? "processing"
          : "receiving";
      if (
        opts.connectionId &&
        runtime.listener.lastEmittedStatus !== preTurnStatus
      ) {
        runtime.listener.lastEmittedStatus = preTurnStatus;
        opts.onStatusChange?.(preTurnStatus, opts.connectionId);
      }
      await processQueuedTurn(queuedTurn, dequeuedBatch);
      emitListenerStatus(
        runtime.listener,
        opts.onStatusChange,
        opts.connectionId,
      );
      // Turn end boundary: repair any queue/loop frame the turn's own
      // change-driven emissions failed to deliver.
      const endTransport = resolveQueuePumpTransport(runtime, socket);
      if (endTransport) emitTurnBoundaryStatus(runtime, endTransport);
      evictConversationRuntimeIfIdle(runtime);
    }
  } finally {
    runtime.queuePumpActive = false;
    evictConversationRuntimeIfIdle(runtime);
  }
}

export function scheduleQueuePump(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  opts: StartListenerOptions,
  processQueuedTurn: (
    queuedTurn: IncomingMessage,
    dequeuedBatch: DequeuedBatch,
  ) => Promise<void>,
): void {
  if (runtime.queuePumpScheduled) {
    return;
  }
  runtime.queuePumpScheduled = true;
  runtime.messageQueue = runtime.messageQueue
    .then(async () => {
      runtime.queuePumpScheduled = false;
      if (
        runtime.listener !== getActiveRuntime() ||
        runtime.listener.intentionallyClosed
      ) {
        return;
      }
      await drainQueuedMessages(runtime, socket, opts, processQueuedTurn);
    })
    .catch((error: unknown) => {
      runtime.queuePumpScheduled = false;
      trackBoundaryError({
        errorType: "listener_queue_pump_failed",
        error,
        context: "listener_queue_pump",
      });
      debugWarn("Listen", "Error in queue pump:", error);
      emitListenerStatus(
        runtime.listener,
        opts.onStatusChange,
        opts.connectionId,
      );
      evictConversationRuntimeIfIdle(runtime);
    });
}
