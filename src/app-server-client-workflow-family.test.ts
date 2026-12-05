/**
 * `workflow_executions_list` wrapper coverage.
 *
 * Its own file rather than another row in the family table: that table's file
 * is close to the source-size ceiling, and this wrapper has one shape to pin —
 * the discriminant, the forwarded scope, and the response correlation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeClient,
  expectFamilyCorrelation,
  FAMILY_RUNTIME,
  FakeSocket,
  sentCommand,
} from "@/test-utils/app-server-client-harness";

const runtime = FAMILY_RUNTIME;

afterEach(() => {
  FakeSocket.instances = [];
});

describe("workflow family helper", () => {
  test("workflowExecutionsList sends the scope and correlates the run list", async () => {
    await expectFamilyCorrelation([
      {
        name: "workflowExecutionsList",
        expectedType: "workflow_executions_list",
        responseType: "workflow_executions_list_response",
        body: { runtime },
        invoke: (client) => client.workflowExecutionsList({ runtime }),
      },
    ]);
  });

  test("the forwarded frame carries the whole runtime scope", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.workflowExecutionsList({ runtime });
    expect(sentCommand(socket)).toMatchObject({
      type: "workflow_executions_list",
      runtime: {
        agent_id: runtime.agent_id,
        conversation_id: runtime.conversation_id,
      },
    });
    // No per-run filter field: the command addresses one conversation, and a
    // task id would be a second, narrower read this wire does not have.
    expect(sentCommand(socket)).not.toHaveProperty("task_id");

    const response = {
      type: "workflow_executions_list_response",
      request_id: sentCommand(socket).request_id,
      success: true,
      runs: [
        {
          task_id: "workflow_1",
          status: "completed",
          finished_at_ms: 1_700_000_000_000,
        },
      ],
      retention_ms: 300_000,
    };
    socket.receive(response);
    expect(await pending).toEqual(response as never);
    client.close();
  });
});
