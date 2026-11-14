import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import type { ConversationRuntime, IncomingMessage } from "./types";

export function getInboundClientMessageId(
  incoming: IncomingMessage,
): string | undefined {
  return getInboundClientMessageIds(incoming)[0];
}

export function getInboundClientMessageIds(
  incoming: IncomingMessage,
): string[] {
  return incoming.messages.flatMap((payload) => {
    if (!("content" in payload)) return [];
    const clientMessageId = (
      payload as MessageCreate & { client_message_id?: string }
    ).client_message_id;
    return clientMessageId ? [clientMessageId] : [];
  });
}

export function enqueueInboundUserMessage(
  runtime: ConversationRuntime,
  incoming: IncomingMessage,
): boolean {
  return enqueueInboundUserMessageWithReason(runtime, incoming).ok;
}

export type EnqueueInboundUserMessageResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Queue one inbound payload, reporting *why* it was refused.
 *
 * The boolean wrapper above stays for the many callers that only need
 * "queued or not"; the acknowledgement path needs the reason so a rejected
 * input reaches the client as `ack.error` instead of a silent drop.
 *
 * `fallbackClientMessageId` lets the dispatch path reuse the id it already
 * wrote to `input-disposition.json` when the client supplied none, so the
 * dequeue cleanup can address that exact ledger entry.
 */
export function enqueueInboundUserMessageWithReason(
  runtime: ConversationRuntime,
  incoming: IncomingMessage,
  fallbackClientMessageId?: string,
): EnqueueInboundUserMessageResult {
  const firstUserPayload = incoming.messages.find(
    (payload): payload is MessageCreate & { client_message_id?: string } =>
      "content" in payload,
  );
  if (!firstUserPayload) {
    return { ok: false, reason: "listener_queue_no_content" };
  }

  // A new user message releases anything parked by an earlier interrupt, so
  // the parked messages run first and this one follows in order.
  runtime.queueRuntime.resume();
  const enqueuedItem = runtime.queueRuntime.enqueue({
    kind: "message",
    source: "user",
    content: firstUserPayload.content,
    clientMessageId:
      firstUserPayload.client_message_id ??
      fallbackClientMessageId ??
      `cm-submit-${crypto.randomUUID()}`,
    agentId: incoming.agentId,
    conversationId: incoming.conversationId || "default",
    ...(incoming.noCoalesce ? { noCoalesce: true } : {}),
  } as Parameters<typeof runtime.queueRuntime.enqueue>[0]);
  if (!enqueuedItem) {
    return { ok: false, reason: "listener_queue_capacity" };
  }

  runtime.queuedMessagesByItemId.set(enqueuedItem.id, incoming);
  return { ok: true };
}
