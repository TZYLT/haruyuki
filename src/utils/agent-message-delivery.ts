/**
 * Cross-agent message delivery seam (U-22, channel A).
 *
 * `SendAgentMessage` lives in `tools/` and cannot import the websocket listener,
 * which is the only layer that can hand a message to a target *turn*. This
 * module is the seam between them, in the same style as
 * `utils/message-queue-bridge`: the active consumer installs a deliverer on
 * start and clears it on shutdown, and a process with no consumer reports
 * `unavailable` so the tool falls back to the notes queue (channel C).
 *
 * The deliverer is allowed to answer asynchronously because the listener has to
 * ask the backend whether the target conversation is hidden before it may write
 * into it. A missing registration, a throw, or a rejection all mean
 * `unavailable` — a delivery failure must never fail the sending tool.
 */

export interface AgentMessageDelivery {
  /** Addressed agent; the listener keys its conversation runtimes by it. */
  agentId: string;
  /** The target thread when the sender named one; absent means its default. */
  conversationId?: string;
  /** Message body, already trimmed and length-checked by the tool. */
  text: string;
  /** Sender identity, so the delivered turn can be attributed to an agent. */
  fromAgentId: string;
  /**
   * The send's idempotency key. Channel A delivers immediately and cannot be
   * undone, so the seam itself remembers the keys it has already handed over;
   * a retry with the same key answers `"duplicate"` and is not queued again.
   */
  clientMessageId?: string;
}

/**
 * `delivered` — the consumer queued it for the target's next turn.
 * `duplicate` — this exact send already reached the same target in this process;
 * nothing was queued again.
 * `unavailable` — nobody in this process can reach the target; the caller falls
 * back to the notes queue.
 * `refused` — the target address is one this process must not write into (a
 * hidden conversation is read-only), so the caller must *not* fall back: the
 * notes queue is agent-scoped and would deliver the text into whatever
 * conversation the agent runs next.
 */
export type AgentMessageDeliveryResult =
  | "delivered"
  | "duplicate"
  | "unavailable"
  | "refused";

export type AgentMessageDeliverer = (
  message: AgentMessageDelivery,
) => AgentMessageDeliveryResult | Promise<AgentMessageDeliveryResult>;

let deliverer: AgentMessageDeliverer | null = null;

/**
 * Idempotency memory for channel A, bounded and least-recently-used.
 *
 * Per target, because the same text to two targets is two sends. Bounded
 * because a long-lived listener would otherwise keep every key it ever saw.
 */
const MAX_REMEMBERED_DELIVERIES = 512;
const deliveredKeys = new Map<string, true>();

function deliveryKey(message: AgentMessageDelivery): string | undefined {
  if (!message.clientMessageId) return undefined;
  return JSON.stringify([
    message.agentId,
    message.conversationId ?? "",
    message.fromAgentId,
    message.clientMessageId,
  ]);
}

/** Remember one delivered key, evicting the oldest past the cap. */
function rememberDelivery(key: string): void {
  deliveredKeys.delete(key);
  deliveredKeys.set(key, true);
  if (deliveredKeys.size > MAX_REMEMBERED_DELIVERIES) {
    const oldest = deliveredKeys.keys().next();
    if (!oldest.done) deliveredKeys.delete(oldest.value);
  }
}

/**
 * Install (or clear, with `null`) the process-wide deliverer. The listener owns
 * this registration; tests restore it in `afterEach`.
 */
export function setAgentMessageDeliverer(
  fn: AgentMessageDeliverer | null,
): void {
  deliverer = fn;
}

/** Drop the remembered keys (tests, and process-service teardown). */
export function clearDeliveredAgentMessages(): void {
  deliveredKeys.clear();
}

/**
 * Offer one message to the in-process consumer.
 *
 * Returns a non-`unavailable` answer only when a registered deliverer says so;
 * an absent consumer, a throw, a rejection and an unexpected answer are all
 * `"unavailable"`. The caller owns the fallback, not the failure. A key that
 * already reached this target short-circuits to `"duplicate"` without calling
 * the deliverer at all, which is what keeps a retried send to a live target from
 * arriving twice.
 */
export async function deliverAgentMessage(
  message: AgentMessageDelivery,
): Promise<AgentMessageDeliveryResult> {
  const key = deliveryKey(message);
  if (key !== undefined && deliveredKeys.has(key)) return "duplicate";
  const active = deliverer;
  if (active === null) return "unavailable";
  try {
    const result = await active(message);
    if (result === "delivered") {
      if (key !== undefined) rememberDelivery(key);
      return "delivered";
    }
    if (result === "refused") return "refused";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}
