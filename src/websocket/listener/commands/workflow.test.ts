/**
 * Read-only workflow run listing for app-server clients.
 *
 * The handler projects the in-process registry onto the wire, filtered to the
 * requesting conversation. These cases cover the parts a page depends on: a
 * finished run keeps its `finished_at_ms`, another conversation's run is not
 * visible, a run with no owner is not visible either, and a failed read is a
 * refusal rather than an empty list.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type WebSocket from "ws";
import {
  __resetWorkflowExecutionsForTests,
  finishWorkflowExecution,
  recordWorkflowProgress,
  registerWorkflowExecution,
  WORKFLOW_FINISHED_RUN_RETENTION_MS,
} from "@/tools/workflow/execution-registry";
import type {
  WorkflowExecutionsListCommand,
  WorkflowExecutionsListResponseMessage,
} from "@/types/workflow-protocol";
import type { SafeSocketSend } from "./types";
import {
  handleWorkflowExecutionsListCommand,
  handleWorkflowProtocolCommand,
} from "./workflow";

const META = {
  name: "review",
  description: "review the diff",
  phases: [{ title: "Scan" }],
};

const SCOPE = { agentId: "agent-a", conversationId: "conv-a" };

let sent: WorkflowExecutionsListResponseMessage[] = [];

const socket = {} as WebSocket;

function capture(): SafeSocketSend {
  return (_socket, payload) => {
    sent.push(payload as WorkflowExecutionsListResponseMessage);
    return true;
  };
}

function register(
  taskId: string,
  options: {
    scope?: { agentId: string; conversationId: string };
    startedAt?: number;
  } = {},
): void {
  registerWorkflowExecution({
    taskId,
    executionDir: `/runs/${taskId}`,
    outputFile: `/runs/${taskId}/out.log`,
    meta: META,
    startedAt: options.startedAt ?? 1_000,
    ...(options.scope ? { runtimeScope: options.scope } : {}),
  });
}

function command(
  overrides: Partial<WorkflowExecutionsListCommand> = {},
): WorkflowExecutionsListCommand {
  return {
    type: "workflow_executions_list",
    request_id: "req-1",
    runtime: { agent_id: SCOPE.agentId, conversation_id: SCOPE.conversationId },
    ...overrides,
  };
}

async function run(
  overrides: Partial<WorkflowExecutionsListCommand> = {},
  list?: Parameters<typeof handleWorkflowExecutionsListCommand>[3],
): Promise<WorkflowExecutionsListResponseMessage> {
  await handleWorkflowExecutionsListCommand(
    command(overrides),
    capture(),
    socket,
    list,
  );
  const last = sent[sent.length - 1];
  if (!last) throw new Error("expected one response");
  return last;
}

describe("workflow_executions_list", () => {
  afterEach(() => {
    __resetWorkflowExecutionsForTests();
    sent = [];
  });

  test("returns only this conversation's runs, oldest first", async () => {
    register("workflow_1", { scope: SCOPE, startedAt: 1_000 });
    register("workflow_3", { scope: SCOPE, startedAt: 3_000 });
    register("workflow_2", {
      scope: { agentId: "agent-a", conversationId: "conv-b" },
      startedAt: 2_000,
    });
    register("workflow_4", {
      scope: { agentId: "agent-b", conversationId: "conv-a" },
      startedAt: 2_500,
    });
    // A run with no owner belongs to no conversation and must not leak in.
    register("workflow_5", { startedAt: 2_600 });

    const response = await run();

    expect(response.success).toBe(true);
    expect(response.request_id).toBe("req-1");
    expect(response.runs.map((entry) => entry.task_id)).toEqual([
      "workflow_1",
      "workflow_3",
    ]);
    expect(response.runs[0]).toMatchObject({
      name: "review",
      description: "review the diff",
      status: "running",
      started_at_ms: 1_000,
      finished_at_ms: null,
      execution_dir: "/runs/workflow_1",
      output_file: "/runs/workflow_1/out.log",
      error: null,
    });
  });

  test("a finished run keeps its finish time and final numbers", async () => {
    register("workflow_1", { scope: SCOPE, startedAt: 1_000 });
    recordWorkflowProgress("workflow_1", { kind: "phase", title: "Scan" });
    recordWorkflowProgress("workflow_1", {
      kind: "agent",
      callIndex: 0,
      label: "scan",
      phase: "Scan",
      status: "done",
      totalTokens: 120,
      durationMs: 900,
    });
    recordWorkflowProgress("workflow_1", {
      kind: "log",
      message: "done scanning",
    });
    finishWorkflowExecution("workflow_1", { status: "completed" });

    const [entry] = (await run()).runs;

    expect(entry?.status).toBe("completed");
    expect(entry?.finished_at_ms).toEqual(expect.any(Number));
    expect(entry?.finished_at_ms).toBeGreaterThan(0);
    expect(entry?.duration_ms).toBeGreaterThanOrEqual(0);
    expect(entry?.agents_total).toBe(1);
    expect(entry?.agents_done).toBe(1);
    expect(entry?.agents_failed).toBe(0);
    expect(entry?.agents_running).toBe(0);
    expect(entry?.total_tokens).toBe(120);
    expect(entry?.logs).toEqual(["done scanning"]);
    expect(entry?.phases).toEqual([
      {
        title: "Scan",
        agents: [
          {
            call_index: 0,
            label: "scan",
            phase: "Scan",
            status: "done",
            duration_ms: 900,
            total_tokens: 120,
          },
        ],
      },
    ]);
  });

  test("a failed run carries the engine's error", async () => {
    register("workflow_1", { scope: SCOPE });
    finishWorkflowExecution("workflow_1", {
      status: "failed",
      error: "script threw",
    });

    const [entry] = (await run()).runs;
    expect(entry?.status).toBe("failed");
    expect(entry?.error).toBe("script threw");
    expect(entry?.finished_at_ms).toEqual(expect.any(Number));
  });

  test("an empty window is success with no runs, and states the retention", async () => {
    const response = await run();
    expect(response).toMatchObject({
      success: true,
      runs: [],
      retention_ms: WORKFLOW_FINISHED_RUN_RETENTION_MS,
    });
  });

  test("a failed read is a refusal, never an empty list", async () => {
    const response = await run({}, () => {
      throw new Error("registry unavailable");
    });
    expect(response).toMatchObject({
      success: false,
      runs: [],
      retention_ms: WORKFLOW_FINISHED_RUN_RETENTION_MS,
      error: "registry unavailable",
    });
  });
});

describe("handleWorkflowProtocolCommand", () => {
  afterEach(() => __resetWorkflowExecutionsForTests());

  test("dispatches the command and lets the next family see everything else", async () => {
    const tasks: Array<() => Promise<void>> = [];
    const context = {
      socket,
      safeSocketSend: capture(),
      runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
        tasks.push(task);
      },
    };
    register("workflow_1", { scope: SCOPE });
    sent = [];

    expect(handleWorkflowProtocolCommand({ type: "topic_list" }, context)).toBe(
      false,
    );
    expect(tasks).toEqual([]);

    expect(handleWorkflowProtocolCommand(command(), context)).toBe(true);
    expect(tasks).toHaveLength(1);
    await tasks[0]?.();
    expect(sent.map((entry) => entry.request_id)).toEqual(["req-1"]);
  });

  test("a malformed frame falls through instead of answering", () => {
    const tasks: Array<() => Promise<void>> = [];
    const context = {
      socket,
      safeSocketSend: capture(),
      runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
        tasks.push(task);
      },
    };
    expect(
      handleWorkflowProtocolCommand(
        { type: "workflow_executions_list", request_id: "req-1" },
        context,
      ),
    ).toBe(false);
    expect(tasks).toEqual([]);
  });
});
