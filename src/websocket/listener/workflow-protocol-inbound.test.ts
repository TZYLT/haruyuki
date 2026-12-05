/**
 * `workflow_executions_list` is a scoped read with no body of its own, so the
 * guard is the only thing standing between an inbound frame and the registry:
 * a missing or empty scope would either read another conversation's runs or
 * match nothing. These cases pin both directions.
 */
import { describe, expect, test } from "bun:test";
import { isWorkflowExecutionsListCommand } from "./workflow-protocol-inbound";

const VALID = {
  type: "workflow_executions_list",
  request_id: "req-1",
  runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
};

describe("isWorkflowExecutionsListCommand", () => {
  test("accepts a well-formed scoped read", () => {
    expect(isWorkflowExecutionsListCommand(VALID)).toBe(true);
    // `acting_user_id` is part of the shared scope shape and stays tolerated.
    expect(
      isWorkflowExecutionsListCommand({
        ...VALID,
        runtime: { ...VALID.runtime, acting_user_id: "user-1" },
      }),
    ).toBe(true);
  });

  test("rejects a frame without a usable request id", () => {
    expect(
      isWorkflowExecutionsListCommand({ ...VALID, request_id: undefined }),
    ).toBe(false);
    expect(isWorkflowExecutionsListCommand({ ...VALID, request_id: "" })).toBe(
      false,
    );
    expect(isWorkflowExecutionsListCommand({ ...VALID, request_id: 7 })).toBe(
      false,
    );
  });

  test("rejects a frame without a complete scope", () => {
    expect(
      isWorkflowExecutionsListCommand({ ...VALID, runtime: undefined }),
    ).toBe(false);
    expect(
      isWorkflowExecutionsListCommand({
        ...VALID,
        runtime: { conversation_id: "conv-1" },
      }),
    ).toBe(false);
    expect(
      isWorkflowExecutionsListCommand({
        ...VALID,
        runtime: { agent_id: "", conversation_id: "conv-1" },
      }),
    ).toBe(false);
    // An empty conversation is refused rather than widened to "every
    // conversation": the read is defined as one conversation's runs.
    expect(
      isWorkflowExecutionsListCommand({
        ...VALID,
        runtime: { agent_id: "agent-1", conversation_id: "" },
      }),
    ).toBe(false);
  });

  test("rejects another discriminant and non-objects", () => {
    expect(
      isWorkflowExecutionsListCommand({ ...VALID, type: "topic_list" }),
    ).toBe(false);
    expect(isWorkflowExecutionsListCommand(null)).toBe(false);
    expect(isWorkflowExecutionsListCommand([])).toBe(false);
    expect(isWorkflowExecutionsListCommand("workflow_executions_list")).toBe(
      false,
    );
  });
});
