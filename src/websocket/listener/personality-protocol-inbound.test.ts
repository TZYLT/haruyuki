/**
 * Inbound validation for `agent_personality_apply` (W4).
 *
 * Mirrors `usage-protocol-inbound.test.ts`: one table of valid frames, one of
 * broken envelopes, plus the deliberate gap this family keeps — a syntactically
 * valid frame with an unknown preset **is** accepted here, so the handler can
 * answer `unknown_personality` instead of the frame vanishing in
 * `parseServerMessage`.
 */
import { describe, expect, test } from "bun:test";
import { isAgentPersonalityApplyCommand } from "./personality-protocol-inbound";

const BASE = {
  type: "agent_personality_apply",
  request_id: "req-1",
  agent_id: "agent-1",
  personality: "memo",
};

describe("isAgentPersonalityApplyCommand", () => {
  test("accepts every preset the create_agent set allows", () => {
    for (const personality of [
      "memo",
      "tutorial",
      "blank",
      "linus",
      "kawaii",
    ]) {
      expect(isAgentPersonalityApplyCommand({ ...BASE, personality })).toBe(
        true,
      );
    }
  });

  test("accepts an unknown preset so the handler can answer unknown_personality", () => {
    // Rejecting it here would drop the frame in `parseServerMessage` and the
    // client would see a timeout rather than a machine-readable reason.
    expect(
      isAgentPersonalityApplyCommand({ ...BASE, personality: "coding" }),
    ).toBe(true);
    expect(
      isAgentPersonalityApplyCommand({ ...BASE, personality: "nonsense" }),
    ).toBe(true);
  });

  test("narrows to the command type", () => {
    const value: unknown = { ...BASE };
    expect(isAgentPersonalityApplyCommand(value)).toBe(true);
    if (!isAgentPersonalityApplyCommand(value)) throw new Error("not narrowed");
    // The narrowed value exposes exactly the fields the handler reads.
    expect(value.request_id).toBe("req-1");
    expect(value.agent_id).toBe("agent-1");
    expect(value.personality).toBe("memo");
  });

  test("rejects a missing or empty agent_id (never guess a repository)", () => {
    for (const agentId of [undefined, "", "   "]) {
      expect(
        isAgentPersonalityApplyCommand({ ...BASE, agent_id: agentId }),
      ).toBe(false);
    }
  });

  test("rejects a missing or empty request_id", () => {
    for (const requestId of [undefined, "", "  ", 42]) {
      expect(
        isAgentPersonalityApplyCommand({ ...BASE, request_id: requestId }),
      ).toBe(false);
    }
  });

  test("rejects a missing or empty personality", () => {
    for (const personality of [undefined, "", "   ", 1, null]) {
      expect(isAgentPersonalityApplyCommand({ ...BASE, personality })).toBe(
        false,
      );
    }
  });

  test("rejects a different discriminant", () => {
    for (const type of [
      "agent_personality_apply_response",
      "agent_update",
      "personality_apply",
      undefined,
    ]) {
      expect(isAgentPersonalityApplyCommand({ ...BASE, type })).toBe(false);
    }
  });

  test("rejects non-objects, arrays and null", () => {
    for (const value of [null, undefined, "agent_personality_apply", 7, []]) {
      expect(isAgentPersonalityApplyCommand(value)).toBe(false);
    }
  });
});
