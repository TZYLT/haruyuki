import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runWithRuntimeContext } from "@/runtime-context";
import { backgroundTasks } from "@/tools/impl/process_manager";
import {
  type launchSubagent,
  type SpawnBackgroundSubagentTaskArgs,
  task,
} from "@/tools/impl/task";
import {
  getCurrentSubagentDepth,
  runForegroundTask,
} from "@/tools/impl/task-foreground";
import { SUBAGENT_DEPTH_ENV } from "@/tools/subagent-tool-policy";
import type { SubagentLaunchResult } from "@/types/subagent-protocol";

/** Same shape `task.ts` hands its launcher; `TaskArgs` is not exported. */
type TaskLauncher = (
  args: Parameters<typeof launchSubagent>[0],
  options?: Parameters<typeof launchSubagent>[1],
) => Promise<SubagentLaunchResult>;

type ChildOutcome = Parameters<
  NonNullable<SpawnBackgroundSubagentTaskArgs["onComplete"]>
>[0];

/** A listener-owned turn carries its depth here, not in the child env. */
const nestedTurn = {
  executionSettings: {
    allowed_tools: [],
    disallowed_tools: [],
    disable_memory_guard: false,
    subagent_depth: 1,
  },
};

function succeed(
  taskId: string,
  outcome: ChildOutcome,
  result: Partial<{
    agent_id: string | null;
    conversation_id: string | null;
  }> = {},
): TaskLauncher {
  return async (_args, options) => {
    options?.onComplete?.(outcome);
    return {
      success: true,
      task_id: taskId,
      output_file: `/tmp/task-${taskId}.out`,
      agent_id: result.agent_id ?? null,
      conversation_id: result.conversation_id ?? null,
    };
  };
}

let savedDepth: string | undefined;

beforeEach(() => {
  savedDepth = process.env[SUBAGENT_DEPTH_ENV];
  delete process.env[SUBAGENT_DEPTH_ENV];
});

afterEach(() => {
  if (savedDepth === undefined) delete process.env[SUBAGENT_DEPTH_ENV];
  else process.env[SUBAGENT_DEPTH_ENV] = savedDepth;
});

describe("runForegroundTask", () => {
  test("a completed child reports its report, ids and output file", async () => {
    const text = await runForegroundTask(
      {},
      succeed("7", {
        success: true,
        agentId: "agent-1",
        conversationId: "conv-1",
        report: "Did the thing.",
      }),
    );

    expect(text).toContain("Agent completed (task 7)");
    expect(text).toContain("Agent ID: agent-1");
    expect(text).toContain("Conversation ID: conv-1");
    expect(text).toContain("Output file: /tmp/task-7.out");
    expect(text).toContain("Did the thing.");
  });

  test("ids fall back to the launch result when the completion omits them", async () => {
    const text = await runForegroundTask(
      {},
      succeed(
        "8",
        { success: true, report: "Done." },
        { agent_id: "agent-8", conversation_id: "conv-8" },
      ),
    );

    expect(text).toContain("Agent ID: agent-8");
    expect(text).toContain("Conversation ID: conv-8");
  });

  test("a failed launch returns its error without waiting for a report", async () => {
    const text = await runForegroundTask({}, async () => ({
      success: false,
      error: "Invalid subagent type",
    }));

    expect(text).toBe("Error: Invalid subagent type");
  });

  test("a child that fails reports the error instead of a report", async () => {
    const text = await runForegroundTask(
      {},
      succeed("9", { success: false, error: "boom" }),
    );

    expect(text).toContain("Agent failed (task 9)");
    expect(text).toContain("Error: boom");
  });

  test("an aborted call stops the background task", async () => {
    const background = new AbortController();
    const outer = new AbortController();
    const launch: TaskLauncher = async (_args, options) => {
      backgroundTasks.set("11", {
        description: "test",
        subagentType: "general-purpose",
        subagentId: "subagent-11",
        status: "running",
        startTime: new Date(),
        outputFile: "/tmp/task-11.out",
        abortController: background,
      });
      background.signal.addEventListener("abort", () => {
        options?.onComplete?.({ success: false, error: "interrupted by user" });
      });
      return {
        success: true,
        task_id: "11",
        output_file: "/tmp/task-11.out",
        agent_id: null,
        conversation_id: null,
      };
    };

    outer.abort();
    try {
      const text = await runForegroundTask({ signal: outer.signal }, launch);
      expect(background.signal.aborted).toBe(true);
      expect(text).toContain("Agent failed (task 11)");
      expect(text).toContain("interrupted by user");
    } finally {
      backgroundTasks.delete("11");
    }
  });

  test("a long report is truncated instead of flooding the turn", async () => {
    const text = await runForegroundTask(
      {},
      succeed("12", { success: true, report: "x".repeat(40_000) }),
    );

    expect(text).toContain("Agent completed (task 12)");
    expect(text).toContain("Output truncated");
    expect(text.length).toBeLessThan(40_000);
  });

  test("a child that never reports is stopped at the deadline", async () => {
    const background = new AbortController();
    const launch: TaskLauncher = async () => {
      backgroundTasks.set("13", {
        description: "test",
        subagentType: "general-purpose",
        subagentId: "subagent-13",
        status: "running",
        startTime: new Date(),
        outputFile: "/tmp/task-13.out",
        abortController: background,
      });
      // Never calls onComplete: the foreground waiter has nothing to await.
      return {
        success: true,
        task_id: "13",
        output_file: "/tmp/task-13.out",
        agent_id: null,
        conversation_id: null,
      };
    };

    try {
      const text = await runForegroundTask({}, launch, 10);
      expect(background.signal.aborted).toBe(true);
      expect(text).toContain("Agent failed (task 13)");
      expect(text).toContain("did not finish within");
      expect(text).toContain("Output file: /tmp/task-13.out");
    } finally {
      backgroundTasks.delete("13");
    }
  });

  test("a zero timeout waits instead of expiring immediately", async () => {
    const launch: TaskLauncher = async (_args, options) => {
      options?.onComplete?.({ success: true, report: "finished anyway" });
      return {
        success: true,
        task_id: "14",
        output_file: "/tmp/task-14.out",
        agent_id: null,
        conversation_id: null,
      };
    };

    const text = await runForegroundTask({}, launch, 0);
    expect(text).toContain("Agent completed (task 14)");
    expect(text).toContain("finished anyway");
  });
});

describe("current depth", () => {
  test("reads the env marker", () => {
    process.env[SUBAGENT_DEPTH_ENV] = "2";
    expect(getCurrentSubagentDepth()).toBe(2);
  });

  test("reads a listener-hosted turn's depth from the runtime settings", () => {
    runWithRuntimeContext(nestedTurn, () => {
      expect(getCurrentSubagentDepth()).toBe(1);
    });
  });
});

describe("task routing", () => {
  const args = {
    subagent_type: "general-purpose",
    prompt: "p",
    description: "d",
  };

  test("a nested turn runs the Agent call in the foreground", async () => {
    let awaitedCompletion = false;
    const launch: TaskLauncher = async (_args, options) => {
      awaitedCompletion = options?.onComplete !== undefined;
      options?.onComplete?.({ success: true, report: "nested report" });
      return {
        success: true,
        task_id: "21",
        output_file: "/tmp/task-21.out",
        agent_id: null,
        conversation_id: null,
      };
    };

    const text = await runWithRuntimeContext(nestedTurn, () =>
      task({ ...args, deps: { launchSubagentImpl: launch } }),
    );

    expect(awaitedCompletion).toBe(true);
    expect(text).toContain("Agent completed (task 21)");
    expect(text).toContain("nested report");
    expect(text).not.toContain("Task running in background");
  });

  test("the root turn keeps the background lifecycle", async () => {
    let awaitedCompletion: boolean | undefined;
    const launch: TaskLauncher = async (_args, options) => {
      awaitedCompletion = options?.onComplete !== undefined;
      return {
        success: true,
        task_id: "22",
        output_file: "/tmp/task-22.out",
        agent_id: "agent-22",
        conversation_id: "conv-22",
      };
    };

    const text = await task({ ...args, deps: { launchSubagentImpl: launch } });

    expect(awaitedCompletion).toBe(false);
    expect(text).toContain("Task running in background with task ID: 22");
    expect(text).toContain("Agent ID: agent-22");
  });

  test("a nested memory worker keeps the background lifecycle", async () => {
    let awaitedCompletion: boolean | undefined;
    const launch: TaskLauncher = async (_args, options) => {
      awaitedCompletion = options?.onComplete !== undefined;
      return {
        success: true,
        task_id: "23",
        output_file: "/tmp/task-23.out",
        agent_id: null,
        conversation_id: null,
      };
    };

    const text = await runWithRuntimeContext(nestedTurn, () =>
      task({
        ...args,
        subagent_type: "memory",
        deps: { launchSubagentImpl: launch },
      }),
    );

    expect(awaitedCompletion).toBe(false);
    expect(text).toContain("Memory task running in background (23)");
  });
});
