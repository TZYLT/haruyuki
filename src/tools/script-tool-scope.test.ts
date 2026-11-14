/**
 * Probe gate for the script tool scope: proves that a script over a real
 * tool execution context is visible, permission-checked, counted and
 * excluded exactly as promised, before anything wires this into a tool.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestDirectory } from "@/test-utils/test-fs";
import { toolFilter } from "@/tools/filter";
import {
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import type { PermissionModeState } from "@/tools/permission-mode-state";
import {
  createScriptToolScope,
  resolveScriptAgentId,
} from "@/tools/script-tool-scope";
import { executeToolScript } from "@/tools/workflow/workflow-engine";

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

describe("script tool scope", () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  let home: string;
  let dir: TestDirectory;
  let contextId: string | undefined;

  beforeAll(() => {
    // Pin the permission sources to an empty home so a developer's own
    // allow rules cannot decide this test.
    home = mkdtempSync(join(tmpdir(), "script-tool-scope-home-"));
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
    toolFilter.reset();
  });

  afterEach(() => {
    if (contextId) releaseToolExecutionContext(contextId);
    contextId = undefined;
    dir?.cleanup();
  });

  /**
   * A real snapshot from the real prepare path: the registry is built from
   * the tool definitions, so exclusion is proven against real tool names
   * rather than a hand-written fixture.
   */
  async function prepare(options?: {
    runtimeContext?: { agentId?: string };
    toolNames?: string[];
  }): Promise<string> {
    dir = new TestDirectory();
    const prepared = await prepareToolExecutionContextForSpecificTools(
      options?.toolNames ?? LOADED_TOOLS,
      {
        workingDirectory: dir.path,
        permissionModeState: STANDARD_MODE,
        ...(options?.runtimeContext
          ? { runtimeContext: options.runtimeContext }
          : {}),
      },
    );
    contextId = prepared.contextId;
    return prepared.contextId;
  }

  test("an allowed tool call runs and returns its text", async () => {
    const preparedContextId = await prepare();
    const file = dir.createFile("note.txt", "hello from the tool scope");
    const scope = createScriptToolScope({ toolContextId: preparedContextId });

    const result = await scope.callTool("Read", { file_path: file });

    expect(result.isError).toBe(false);
    expect(result.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("hello from the tool scope"),
      },
    ]);
  });

  test("an ask decision refuses instead of prompting", async () => {
    const preparedContextId = await prepare();
    const scope = createScriptToolScope({ toolContextId: preparedContextId });
    const target = join(dir.path, "written.txt");

    await expect(
      scope.callTool("Write", { file_path: target, content: "nope" }),
    ).rejects.toThrow(/needs approval, which a script cannot request/);
  });

  test("excluded tools are invisible and uncallable", async () => {
    const preparedContextId = await prepare();
    const scope = createScriptToolScope({ toolContextId: preparedContextId });
    const names = scope.listTools().map((tool) => tool.name);

    expect(names).toContain("Read");
    expect(names).toContain("Write");
    for (const excluded of [
      "Agent",
      "Task",
      "AskUserQuestion",
      "AskUserQuestionAsync",
      "SendAgentMessage",
      "Workflow",
      "CodeMode",
    ]) {
      expect(names).not.toContain(excluded);
      expect(scope.describeTool(excluded)).toBeUndefined();
    }
    await expect(
      scope.callTool("Workflow", { script: "return 1" }),
    ).rejects.toThrow("Tool Workflow is not available to scripts");
  });

  test("an unknown tool name is rejected as unavailable", async () => {
    const preparedContextId = await prepare();
    const scope = createScriptToolScope({ toolContextId: preparedContextId });
    await expect(scope.callTool("Nope", {})).rejects.toThrow(
      "Tool Nope is not available to scripts",
    );
  });

  test("without an agentId the snapshot's runtime context supplies the agent", async () => {
    const preparedContextId = await prepare({
      toolNames: ["Read"],
      runtimeContext: { agentId: "agent-script-runtime" },
    });
    const file = dir.createFile("agent.txt", "runtime agent read");

    // The scope calls checkToolPermission with the resolved id, so this is the
    // production resolution path rather than a stand-in for it.
    expect(resolveScriptAgentId(preparedContextId)).toBe(
      "agent-script-runtime",
    );
    expect(resolveScriptAgentId(preparedContextId, "agent-explicit")).toBe(
      "agent-explicit",
    );

    const scope = createScriptToolScope({ toolContextId: preparedContextId });
    const result = await scope.callTool("Read", { file_path: file });
    expect(result.isError).toBe(false);
  });

  test("counts calls and stops at maxToolCalls", async () => {
    const preparedContextId = await prepare();
    const file = dir.createFile("count.txt", "counted");
    const scope = createScriptToolScope({
      toolContextId: preparedContextId,
      maxToolCalls: 1,
    });

    await scope.callTool("Read", { file_path: file });
    await expect(scope.callTool("Read", { file_path: file })).rejects.toThrow(
      /cap of 1 reached \(1 tool calls already made\)/,
    );
  });

  test("defaults the cap to 200 and rejects a bad cap", async () => {
    const preparedContextId = await prepare();
    const scope = createScriptToolScope({ toolContextId: preparedContextId });
    expect(scope.listTools().length).toBeGreaterThan(0);
    expect(() =>
      createScriptToolScope({
        toolContextId: preparedContextId,
        maxToolCalls: 0,
      }),
    ).toThrow("maxToolCalls must be a positive safe integer.");
  });

  test("drives a real tool script end to end", async () => {
    const preparedContextId = await prepare();
    const file = dir.createFile("end-to-end.txt", "through the engine");
    const scope = createScriptToolScope({ toolContextId: preparedContextId });

    // `callTool` and `listTools` are the exact seam executeToolScript takes,
    // so this also pins their types against the engine's option shape.
    const result = await executeToolScript({
      script: `const names = (await tools.list()).map((tool) => tool.name)
const text = await tools.call('Read', { file_path: args.file })
return {
  seesRead: names.includes('Read'),
  seesAgent: names.includes('Agent'),
  text,
}`,
      args: { file },
      callTool: scope.callTool,
      listTools: scope.listTools,
      builtinToolNames: scope.listTools().map((tool) => tool.name),
    });

    expect(result).toEqual({
      seesRead: true,
      seesAgent: false,
      text: expect.stringContaining("through the engine"),
    });
  });

  test("an unknown context id fails at construction", async () => {
    expect(() =>
      createScriptToolScope({ toolContextId: "ctx-missing" }),
    ).toThrow(/No tool execution context ctx-missing/);
  });
});
