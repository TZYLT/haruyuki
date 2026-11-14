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
}

export type AgentMessageDeliveryResult = "delivered" | "unavailable";

export type AgentMessageDeliverer = (
  message: AgentMessageDelivery,
) => AgentMessageDeliveryResult | Promise<AgentMessageDeliveryResult>;

let deliverer: AgentMessageDeliverer | null = null;

/**
 * Install (or clear, with `null`) the process-wide deliverer. The listener owns
 * this registration; tests restore it in `afterEach`.
 */
export function setAgentMessageDeliverer(
  fn: AgentMessageDeliverer | null,
): void {
  deliverer = fn;
}

/**
 * Offer one message to the in-process consumer.
 *
 * Returns `"delivered"` only when a registered deliverer says so; everything
 * else — no consumer, a throw, a rejection, an unexpected answer — is
 * `"unavailable"`. The caller owns the fallback, not the failure.
 */
export async function deliverAgentMessage(
  message: AgentMessageDelivery,
): Promise<AgentMessageDeliveryResult> {
  const active = deliverer;
  if (active === null) return "unavailable";
  try {
    const result = await active(message);
    return result === "delivered" ? "delivered" : "unavailable";
  } catch {
    return "unavailable";
  }
}
