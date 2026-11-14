/**
 * The cross-agent delivery seam (U-22, channel A).
 *
 * What matters here is the contract the tool depends on: a registered consumer
 * answers for itself, and every other state — no consumer, a throw, a rejection
 * — is `unavailable` rather than an error. The registration is process-wide, so
 * every case restores it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type AgentMessageDelivery,
  type AgentMessageDeliveryResult,
  deliverAgentMessage,
  setAgentMessageDeliverer,
} from "@/utils/agent-message-delivery";

const MESSAGE: AgentMessageDelivery = {
  agentId: "agent-target",
  conversationId: "local-conv-target",
  text: "the migration is done",
  fromAgentId: "agent-sender",
};

afterEach(() => {
  setAgentMessageDeliverer(null);
});

describe("agent message delivery seam", () => {
  test("is unavailable when no consumer registered", async () => {
    expect(await deliverAgentMessage(MESSAGE)).toBe("unavailable");
  });

  test("hands the message to the registered deliverer verbatim", async () => {
    const seen: AgentMessageDelivery[] = [];
    setAgentMessageDeliverer((message) => {
      seen.push(message);
      return "delivered";
    });

    expect(await deliverAgentMessage(MESSAGE)).toBe("delivered");
    expect(seen).toEqual([MESSAGE]);
  });

  test("accepts an asynchronous deliverer", async () => {
    setAgentMessageDeliverer(
      async (): Promise<AgentMessageDeliveryResult> => "delivered",
    );
    expect(await deliverAgentMessage(MESSAGE)).toBe("delivered");
  });

  test("a throwing deliverer is unavailable, never an error for the tool", async () => {
    setAgentMessageDeliverer(() => {
      throw new Error("listener exploded");
    });

    expect(await deliverAgentMessage(MESSAGE)).toBe("unavailable");
  });

  test("a rejected asynchronous deliverer is unavailable too", async () => {
    setAgentMessageDeliverer(async () => {
      throw new Error("listener exploded");
    });

    expect(await deliverAgentMessage(MESSAGE)).toBe("unavailable");
  });

  test("clearing the registration stops delivery", async () => {
    setAgentMessageDeliverer(() => "delivered");
    expect(await deliverAgentMessage(MESSAGE)).toBe("delivered");

    setAgentMessageDeliverer(null);
    expect(await deliverAgentMessage(MESSAGE)).toBe("unavailable");
  });
});
