/**
 * CodeMode behavior: a script over a real tool scope, the permission and
 * visibility rules a script inherits, the call cap, and the foreground-to-
 * background handoff with its task notification.
 *
 * The background cases inject the runner and the queue seams instead of
 * starting real work, so this file never touches a permission prompt or a
 * child process.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestDirectory } from "@/test-utils/test-fs";
import { toolFilter } from "@/tools/filter";
import {
  type CodeModeDeps,
  type CodeModeToolScope,
  code_mode,
} from "@/tools/impl/code-mode";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import type { PermissionModeState } from "@/tools/permission-mode-state";
import { createScriptToolScope } from "@/tools/script-tool-scope";
import type { QueuedMessage } from "@/utils/message-queue-bridge";
import { killBackgroundProcess } from "./kill-bash";
import { backgroundProcesses } from "./process_manager";

/** The tools the fake invoking turn had loaded. */
const LOADED_TOOLS = [
  "Read",
  "Write",
  "Task",
  "Workflow",
  "AskUserQuestionAsync",
];

/** Standard mode: Read is allowed, Write needs approval. */
const STANDARD_MODE: PermissionModeState = { mode: "standard" };

function fakeScope(): CodeModeToolScope {
  return {
    listTools: () => [{ name: "Read", description: "Read a file" }],
    callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(condition()).toBe(true);
}

describe("code_mode", () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const taskIds: string[] = [];
  let home: string;
  let scratch: string;
  let dir: TestDirectory | undefined;
  let contextId: string | undefined;

  beforeAll(() => {
    // Pin the permission sources to an empty home so a developer's own allow
    // rules cannot decide these tests.
    home = mkdtempSync(join(tmpdir(), "code-mode-home-"));
    scratch = mkdtempSync(join(tmpdir(), "code-mode-output-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    toolFilter.reset();
  });

  afterAll(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    rmSync(home, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
    toolFilter.reset();
  });

  afterEach(() => {
    if (contextId) releaseToolExecutionContext(contextId);
    contextId = undefined;
    dir?.cleanup();
    dir = undefined;
    for (const taskId of taskIds) backgroundProcesses.delete(taskId);
    taskIds.length = 0;
  });

  /** A real snapshot from the real prepare path, over real tool definitions. */
  async function prepare(toolNames: string[] = LOADED_TOOLS): Promise<string> {
    dir = new TestDirectory();
    const prepared = await prepareToolExecutionContextForSpecificTools(
      toolNames,
      {
        workingDirectory: dir.path,
        permissionModeState: STANDARD_MODE,
      },
    );
    contextId = prepared.contextId;
    return prepared.contextId;
  }

  function outputPathFor(): (taskId: string) => string {
    return (taskId) => join(scratch, `${taskId}.log`);
  }

  test("calls an allowed tool through tools.call and returns result plus log output", async () => {
    const preparedContextId = await prepare();
    const file = dir?.createFile("note.txt", "hello from code mode");
    const scope = createScriptToolScope({ toolContextId: preparedContextId });

    const result = await code_mode({
      code: `log("reading")
const text = await tools.call("Read", { file_path: args.file })
const names = (await tools.list()).map((tool) => tool.name)
return { text, names }`,
      args: { file },
      scriptToolScope: scope,
    });

    expect(result.status).toBe("success");
    const payload = JSON.parse(result.content) as {
      result: { text: string; names: string[] };
      output: string[];
    };
    expect(payload.result.text).toContain("hello from code mode");
    expect(payload.result.names).toContain("Read");
    expect(payload.output).toEqual(["reading"]);
  });

  test("passes args through to the script verbatim", async () => {
    const preparedContextId = await prepare();
    const scope = createScriptToolScope({ toolContextId: preparedContextId });
    const input = { files: ["a.txt", "b.txt"], options: { depth: 2 } };

    const result = await code_mode({
      code: "return { got: args, isObject: typeof args === 'object' }",
      args: input,
      scriptToolScope: scope,
    });

    expect(result.status).toBe("success");
    const payload = JSON.parse(result.content) as {
      result: { got: unknown; isObject: boolean };
    };
    expect(payload.result.got).toEqual(input);
    expect(payload.result.isObject).toBe(true);
  });

  test("an ask decision is returned as a tool error, not thrown at the host", async () => {
    const preparedContextId = await prepare();
    const target = join(dir?.path ?? scratch, "written.txt");
    const scope = createScriptToolScope({ toolContextId: preparedContextId });

    const result = await code_mode({
      code: `return await tools.call("Write", { file_path: args.file, content: "no" })`,
      args: { file: target },
      scriptToolScope: scope,
    });

    expect(result.status).toBe("error");
    expect(result.content).toContain(
      "needs approval, which a script cannot request",
    );
    expect(existsSync(target)).toBe(false);
  });

  test("excluded tools are not visible to a script", async () => {
    const preparedContextId = await prepare();
    const scope = createScriptToolScope({ toolContextId: preparedContextId });

    const result = await code_mode({
      code: `const names = (await tools.list()).map((tool) => tool.name)
return { names, hidden: [typeof tools.Workflow, typeof tools.Task, typeof tools.CodeMode] }`,
      scriptToolScope: scope,
    });

    expect(result.status).toBe("success");
    const payload = JSON.parse(result.content) as {
      result: { names: string[]; hidden: string[] };
    };
    expect(payload.result.names).toContain("Read");
    for (const excluded of [
      "Agent",
      "Task",
      "AskUserQuestion",
      "AskUserQuestionAsync",
      "Workflow",
      "CodeMode",
    ]) {
      expect(payload.result.names).not.toContain(excluded);
    }
    expect(payload.result.hidden).toEqual([
      "undefined",
      "undefined",
      "undefined",
    ]);
  });

  test("stops at the script tool-call cap", async () => {
    const preparedContextId = await prepare();
    const file = dir?.createFile("cap.txt", "counted");
    const scope = createScriptToolScope({
      toolContextId: preparedContextId,
      maxToolCalls: 1,
    });

    const result = await code_mode({
      code: `await tools.call("Read", { file_path: args.file })
return await tools.call("Read", { file_path: args.file })`,
      args: { file },
      scriptToolScope: scope,
    });

    expect(result.status).toBe("error");
    expect(result.content).toContain("cap of 1 reached");
  });

  test("a TypeScript-only syntax error reports the plain-JavaScript rule", async () => {
    const preparedContextId = await prepare();
    const scope = createScriptToolScope({ toolContextId: preparedContextId });

    const result = await code_mode({
      code: "const x: number = 1; return x",
      scriptToolScope: scope,
    });

    expect(result.status).toBe("error");
    expect(result.content).toContain("plain JavaScript, not TypeScript");
  });

  test("refuses empty code and a missing scope without running anything", async () => {
    const empty = await code_mode({
      code: "   ",
      scriptToolScope: fakeScope(),
    });
    expect(empty.status).toBe("error");
    expect(empty.content).toContain("non-empty JavaScript function body");

    const unscoped = await code_mode({ code: "return 1" });
    expect(unscoped.status).toBe("error");
    expect(unscoped.content).toContain("not wired");
  });

  test("the manager path injects the scope, so a direct executeTool call runs end to end", async () => {
    const preparedContextId = await prepare(["Read", "CodeMode"]);
    const file = dir?.createFile("seam.txt", "through the manager");

    // No `scriptToolScope` here: the manager builds it from the tool context
    // and hands it down, which is the production path. This is what proves the
    // wiring rather than the injected-seam tests above.
    const result = await executeTool(
      "CodeMode",
      {
        code: `const names = (await tools.list()).map((tool) => tool.name)
const text = await tools.call("Read", { file_path: args.file })
return { names, text }`,
        args: { file },
      },
      { toolContextId: preparedContextId },
    );

    expect(result.status).toBe("success");
    expect(result.toolReturn).not.toContain("not wired");
    const payload = JSON.parse(result.toolReturn as string) as {
      result: { names: string[]; text: string };
    };
    expect(payload.result.names).toContain("Read");
    // CodeMode is still excluded from the scope it hands to itself.
    expect(payload.result.names).not.toContain("CodeMode");
    expect(payload.result.text).toContain("through the manager");
  });

  test("run_in_background returns a task id and queues one completion notification", async () => {
    const queued: QueuedMessage[] = [];
    const deps: Partial<CodeModeDeps> = {
      runScriptImpl: async (options) => ({
        sawArgs: options.args,
        echo: "done",
      }),
      addToMessageQueueImpl: (message) => queued.push(message),
      isQueueBridgeConnectedImpl: () => true,
      createBackgroundOutputFileImpl: outputPathFor(),
      assertBackgroundProcessCapacityImpl: () => {},
      scheduleBackgroundProcessCleanupImpl: () => {},
      notifyBackgroundProcessStateChangedImpl: () => {},
    };

    const launch = await code_mode(
      {
        code: "return 1",
        args: { nested: { n: 1 } },
        run_in_background: true,
        scriptToolScope: fakeScope(),
        parentScope: {
          agentId: "agent-code-mode",
          conversationId: "conv-code-mode",
        },
      },
      deps,
    );

    expect(launch.status).toBe("success");
    expect(launch.taskId).toStartWith("code_mode_");
    expect(launch.content).toContain("running in background with ID");
    const taskId = launch.taskId as string;
    taskIds.push(taskId);

    await waitFor(() => queued.length === 1);
    expect(queued[0]?.kind).toBe("task_notification");
    expect(queued[0]?.agentId).toBe("agent-code-mode");
    expect(queued[0]?.conversationId).toBe("conv-code-mode");
    expect(queued[0]?.text).toContain("<status>completed</status>");
    expect(queued[0]?.text).toContain('"nested":{"n":1}');
    expect(queued[0]?.text).toContain('"echo":"done"');
    expect(queued[0]?.text).toContain("Full transcript available at");
    expect(backgroundProcesses.get(taskId)?.status).toBe("completed");
  });

  test("a foreground script that outlives the yield becomes a task, and TaskStop stops it silently", async () => {
    const queued: QueuedMessage[] = [];
    let releaseScript: (() => void) | undefined;
    const deps: Partial<CodeModeDeps> = {
      runScriptImpl: () =>
        new Promise<unknown>((resolve) => {
          releaseScript = () => resolve("late");
        }),
      addToMessageQueueImpl: (message) => queued.push(message),
      isQueueBridgeConnectedImpl: () => true,
      createBackgroundOutputFileImpl: outputPathFor(),
      assertBackgroundProcessCapacityImpl: () => {},
      scheduleBackgroundProcessCleanupImpl: () => {},
      notifyBackgroundProcessStateChangedImpl: () => {},
    };

    const launch = await code_mode(
      {
        code: "await new Promise(() => {})",
        foregroundYieldMs: 20,
        scriptToolScope: fakeScope(),
        parentScope: {
          agentId: "agent-code-mode",
          conversationId: "conv-code-mode",
        },
      },
      deps,
    );

    expect(launch.status).toBe("success");
    expect(launch.content).toContain("still running with task ID");
    const taskId = launch.taskId as string;
    expect(backgroundProcesses.get(taskId)?.status).toBe("running");

    expect(killBackgroundProcess(taskId)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(backgroundProcesses.has(taskId)).toBe(false);

    // The script settling after a deliberate stop must not wake the agent.
    releaseScript?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(queued).toHaveLength(0);
  });
});
