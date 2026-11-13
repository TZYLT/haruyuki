import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyApprovals,
  getMissingRequiredArgs,
  schemaAllowsNull,
  typeAllowsNull,
} from "@/cli/helpers/approval-classification";
import {
  clearModPermissions,
  registerModPermission,
} from "@/mods/permission-registry";
import { clearModTools, registerModTool } from "@/mods/tool-registry";
import type { ToolApprovalPolicy } from "@/mods/types";
import {
  resetPermissionLoaderCacheForTests,
  savePermissionRule,
} from "@/permissions/loader";
import { permissionMode } from "@/permissions/mode";
import {
  loadSpecificTools,
  loadTools,
  prepareCurrentToolExecutionContext,
  prepareToolExecutionContextForSpecificTools,
} from "@/tools/manager";

describe("classifyApprovals", () => {
  const originalMemoryDir = process.env.MEMORY_DIR;
  const tempDirs: string[] = [];

  async function createTempProjectWithAlwaysAskRule(): Promise<string> {
    const projectDir = await mkdtemp(join(tmpdir(), "letta-always-ask-"));
    tempDirs.push(projectDir);
    await savePermissionRule(
      "Bash(git push:*)",
      "alwaysAsk",
      "local",
      projectDir,
    );
    return projectDir;
  }

  function registerTestModTool(
    name: string,
    options: {
      approvalPolicy?: ToolApprovalPolicy;
      requiresApproval?: boolean;
      parameters?: Record<string, unknown>;
    } = {},
  ) {
    registerModTool({
      name,
      description: `${name} test tool`,
      parameters: options.parameters ?? { type: "object", properties: {} },
      owner: {
        id: `global:/tmp/${name}.ts`,
        path: `/tmp/${name}.ts`,
        scope: "global",
        generation: 1,
      },
      path: `/tmp/${name}.ts`,
      requiresApproval: options.requiresApproval ?? true,
      approvalPolicy:
        options.approvalPolicy ??
        (options.requiresApproval === false ? "auto" : "ask"),
      parallelSafe: false,
      activationSignal: new AbortController().signal,
      run: () => "ok",
    });
  }

  afterEach(async () => {
    clearModPermissions();
    clearModTools();
    resetPermissionLoaderCacheForTests();
    permissionMode.reset();
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
    if (originalMemoryDir === undefined) {
      delete process.env.MEMORY_DIR;
    } else {
      process.env.MEMORY_DIR = originalMemoryDir;
    }
  });

  test.each([false, true])(
    "auto-allows doctor evidence with treatAskAsDeny=%s",
    async (treatAskAsDeny) => {
      await loadTools();
      permissionMode.setMode("standard");
      const projectDir = await mkdtemp(
        join(tmpdir(), "letta-doctor-approval-"),
      );
      tempDirs.push(projectDir);
      const approvals = ["local", "api", "cloud"].map((backend) => ({
        toolCallId: `call_evidence_${backend}`,
        toolName: "Bash",
        toolArgs: JSON.stringify({
          command: `haruyuki --backend ${backend} messages list --agent agent-target --conversation conv-target --limit 30 --include-errors`,
          description: "Retrieve conversation evidence",
        }),
      }));

      const result = await classifyApprovals(approvals, {
        requireArgsForAutoApprove: true,
        treatAskAsDeny,
        workingDirectory: projectDir,
      });

      expect(result.autoAllowed.map((entry) => entry.approval)).toEqual(
        approvals,
      );
      expect(result.needsUserInput).toEqual([]);
      expect(result.autoDenied).toEqual([]);
    },
  );

  test("reports missing Bash command as validation error before auto-allow", async () => {
    await loadTools();
    permissionMode.setMode("unrestricted");
    process.env.MEMORY_DIR = "/Users/test/.haruyuki/agents/agent-1/memory";

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call_missing_command",
          toolName: "Bash",
          toolArgs: JSON.stringify({
            description: "Push git changes to remote",
          }),
        },
      ],
      {
        requireArgsForAutoApprove: true,
        workingDirectory: "/Users/test/.haruyuki/agents/agent-1/memory",
      },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(1);

    const [denied] = result.autoDenied;
    expect(denied?.missingRequiredArgs).toEqual(["command"]);
    expect(denied?.denyReason).toBe(
      "Bash tool missing required parameter: command. Received parameters: description",
    );
    expect(denied?.permission.reason).toBe(denied?.denyReason);
  });

  test("flags empty arguments as dropped in transit, not omitted by the model", async () => {
    await loadTools();
    permissionMode.setMode("unrestricted");
    process.env.MEMORY_DIR = "/Users/test/.haruyuki/agents/agent-1/memory";

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call_empty_args",
          toolName: "Bash",
          toolArgs: "{}",
        },
      ],
      {
        requireArgsForAutoApprove: true,
        workingDirectory: "/Users/test/.haruyuki/agents/agent-1/memory",
      },
    );

    expect(result.autoDenied).toHaveLength(1);
    const [denied] = result.autoDenied;
    expect(denied?.missingRequiredArgs).toEqual(["command", "description"]);
    expect(denied?.denyReason).toContain("arrived with empty arguments");
    expect(denied?.denyReason).toContain("Do not resend an identical call");
  });

  test("flags unparseable arguments as truncated in transit", async () => {
    await loadTools();
    permissionMode.setMode("unrestricted");
    process.env.MEMORY_DIR = "/Users/test/.haruyuki/agents/agent-1/memory";

    // Shape of a payload truncated mid-string on the way to the client.
    const truncated = '{"command":"echo hello';

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call_truncated_args",
          toolName: "Bash",
          toolArgs: truncated,
        },
      ],
      {
        requireArgsForAutoApprove: true,
        workingDirectory: "/Users/test/.haruyuki/agents/agent-1/memory",
      },
    );

    expect(result.autoDenied).toHaveLength(1);
    const [denied] = result.autoDenied;
    expect(denied?.parsedArgs).toEqual({});
    expect(denied?.denyReason).toContain(
      `The raw arguments (${truncated.length} chars) were not valid JSON`,
    );
    expect(denied?.denyReason).toContain("Do not resend an identical call");
  });

  test("reports missing exec_command cmd as validation error before auto-allow", async () => {
    await loadSpecificTools(["exec_command"]);
    permissionMode.setMode("unrestricted");

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call_missing_cmd",
          toolName: "exec_command",
          toolArgs: JSON.stringify({
            description: "Wait for command output",
          }),
        },
      ],
      {
        requireArgsForAutoApprove: true,
        workingDirectory: "/tmp/project",
      },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(1);

    const [denied] = result.autoDenied;
    expect(denied?.missingRequiredArgs).toEqual(["cmd"]);
    expect(denied?.denyReason).toBe(
      "exec_command tool missing required parameter: cmd. Received parameters: description",
    );
  });

  test("validates required args against the turn-scoped tool context", async () => {
    await loadTools();
    const { contextId } = await prepareToolExecutionContextForSpecificTools([
      "exec_command",
    ]);
    permissionMode.setMode("unrestricted");

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call_context_missing_cmd",
          toolName: "exec_command",
          toolArgs: JSON.stringify({
            description: "Check diagnostics for broken test mod",
          }),
        },
      ],
      {
        requireArgsForAutoApprove: true,
        toolContextId: contextId,
        workingDirectory: "/tmp/project",
      },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(1);

    const [denied] = result.autoDenied;
    expect(denied?.missingRequiredArgs).toEqual(["cmd"]);
    expect(denied?.denyReason).toBe(
      "exec_command tool missing required parameter: cmd. Received parameters: description",
    );
  });

  test("mod permission overlays deny before unrestricted auto-allow", async () => {
    permissionMode.setMode("unrestricted");
    registerModPermission({
      id: "block-dangerous-shell",
      description: "Block dangerous shell commands",
      path: "/tmp/block-dangerous-shell.ts",
      owner: {
        id: "global:/tmp/block-dangerous-shell.ts",
        path: "/tmp/block-dangerous-shell.ts",
        scope: "global",
        generation: 1,
      },
      activationSignal: new AbortController().signal,
      check(event) {
        if (
          event.toolName === "Bash" &&
          typeof event.args.command === "string" &&
          event.args.command.includes("rm -rf")
        ) {
          return { decision: "deny", reason: "rm is blocked" };
        }
        return undefined;
      },
    });

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call-dangerous",
          toolName: "Bash",
          toolArgs: JSON.stringify({ command: "rm -rf /tmp/nope" }),
        },
      ],
      { workingDirectory: "/tmp/project" },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(1);
    expect(result.autoDenied[0]?.permission).toMatchObject({
      decision: "deny",
      matchedRule: "mod permission:block-dangerous-shell",
      reason: "rm is blocked",
    });
  });

  test("mod permission overlays allow scoped tools before default ask", async () => {
    registerModPermission({
      id: "allow-plan-file",
      description: "Allow writes to the active plan file",
      path: "/tmp/allow-plan-file.ts",
      owner: {
        id: "global:/tmp/allow-plan-file.ts",
        path: "/tmp/allow-plan-file.ts",
        scope: "global",
        generation: 1,
      },
      activationSignal: new AbortController().signal,
      check(event) {
        if (
          event.toolName === "Write" &&
          event.args.file_path === "/tmp/plan.md"
        ) {
          return { decision: "allow", reason: "active plan file" };
        }
        return undefined;
      },
    });

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call-plan-file",
          toolName: "Write",
          toolArgs: JSON.stringify({
            file_path: "/tmp/plan.md",
            content: "# Plan",
          }),
        },
      ],
      { workingDirectory: "/tmp/project" },
    );

    expect(result.autoDenied).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(0);
    expect(result.autoAllowed).toHaveLength(1);
    expect(result.autoAllowed[0]?.permission).toMatchObject({
      decision: "allow",
      matchedRule: "mod permission:allow-plan-file",
      reason: "active plan file",
    });
  });

  test("alwaysAsk rules require user input in unrestricted mode", async () => {
    permissionMode.setMode("unrestricted");
    const projectDir = await createTempProjectWithAlwaysAskRule();

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call-git-push",
          toolName: "Bash",
          toolArgs: JSON.stringify({ command: "git push origin main" }),
        },
      ],
      { workingDirectory: projectDir },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(1);
    expect(result.needsUserInput[0]?.permission).toMatchObject({
      decision: "alwaysAsk",
      matchedRule: "Bash(git push:*)",
      reason: "Matched alwaysAsk rule",
    });
  });

  test("treatAskAsDeny also denies alwaysAsk rules", async () => {
    permissionMode.setMode("unrestricted");
    const projectDir = await createTempProjectWithAlwaysAskRule();

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call-git-push",
          toolName: "Bash",
          toolArgs: JSON.stringify({ command: "git push origin main" }),
        },
      ],
      { workingDirectory: projectDir, treatAskAsDeny: true },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(1);
    expect(result.autoDenied[0]?.permission.decision).toBe("alwaysAsk");
    expect(result.autoDenied[0]?.denyReason).toBe(
      "Tool requires approval (headless mode)",
    );
  });

  test("mod tool alwaysAsk policy requires user input in unrestricted mode", async () => {
    permissionMode.setMode("unrestricted");
    registerTestModTool("exit_plan_mode", { approvalPolicy: "alwaysAsk" });

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call-exit-plan-mode",
          toolName: "exit_plan_mode",
          toolArgs: JSON.stringify({}),
        },
      ],
      { workingDirectory: "/tmp/project" },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(1);
    expect(result.needsUserInput[0]?.permission).toMatchObject({
      decision: "alwaysAsk",
      matchedRule: "mod tool:exit_plan_mode",
      reason: "Mod tool requires explicit approval",
    });
  });

  test("mod tool alwaysAsk policy uses captured tool context", async () => {
    permissionMode.setMode("unrestricted");
    registerTestModTool("exit_plan_mode", { approvalPolicy: "alwaysAsk" });
    const prepared = await prepareCurrentToolExecutionContext({
      workingDirectory: "/tmp/project",
    });
    clearModTools();

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call-exit-plan-mode",
          toolName: "exit_plan_mode",
          toolArgs: JSON.stringify({}),
        },
      ],
      {
        workingDirectory: "/tmp/project",
        toolContextId: prepared.contextId,
      },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(1);
  });

  test("mod tool default ask policy still allows unrestricted auto-approval", async () => {
    permissionMode.setMode("unrestricted");
    registerTestModTool("format_file", { approvalPolicy: "ask" });

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call-format-file",
          toolName: "format_file",
          toolArgs: JSON.stringify({}),
        },
      ],
      { workingDirectory: "/tmp/project" },
    );

    expect(result.autoAllowed).toHaveLength(1);
    expect(result.needsUserInput).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(0);
  });

  test("deny overrides mod tool alwaysAsk policy", async () => {
    permissionMode.setMode("unrestricted");
    registerTestModTool("exit_plan_mode", { approvalPolicy: "alwaysAsk" });
    registerModPermission({
      id: "deny-exit-plan-mode",
      path: "/tmp/deny-exit-plan-mode.ts",
      owner: {
        id: "global:/tmp/deny-exit-plan-mode.ts",
        path: "/tmp/deny-exit-plan-mode.ts",
        scope: "global",
        generation: 1,
      },
      activationSignal: new AbortController().signal,
      check(event) {
        if (event.toolName === "exit_plan_mode") {
          return { decision: "deny", reason: "still planning" };
        }
        return undefined;
      },
    });

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call-exit-plan-mode",
          toolName: "exit_plan_mode",
          toolArgs: JSON.stringify({}),
        },
      ],
      { workingDirectory: "/tmp/project" },
    );

    expect(result.autoAllowed).toHaveLength(0);
    expect(result.needsUserInput).toHaveLength(0);
    expect(result.autoDenied).toHaveLength(1);
    expect(result.autoDenied[0]?.permission).toMatchObject({
      decision: "deny",
      matchedRule: "mod permission:deny-exit-plan-mode",
      reason: "still planning",
    });
  });

  // --- explicit null is a supplied value -----------------------------------
  //
  // Required-argument detection used to treat `null` as absent, so a legitimate
  // `field: null` call to a nullable parameter was denied as "missing required
  // parameter". The schema decides: null is supplied unless the parameter
  // forbids null.

  const nullableParameters = {
    type: "object",
    properties: {
      nullable: { type: ["string", "null"] },
      strict: { type: "string" },
      union: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
    required: ["nullable", "strict", "union"],
  };

  test("counts an explicit null as missing only where the schema forbids null", async () => {
    registerTestModTool("nullable_probe", {
      parameters: nullableParameters,
    });

    const missing = await getMissingRequiredArgs("nullable_probe", {
      nullable: null,
      strict: null,
      union: null,
    });

    expect(missing).toEqual(["strict"]);
  });

  test("still reports required keys that are absent or explicitly undefined", async () => {
    registerTestModTool("absent_probe", { parameters: nullableParameters });

    const missing = await getMissingRequiredArgs("absent_probe", {
      nullable: undefined,
      strict: null,
    });

    expect(missing).toEqual(["nullable", "strict", "union"]);
  });

  test("typeAllowsNull recognises every null-admitting schema shape", () => {
    expect(typeAllowsNull({ type: "null" })).toBe(true);
    expect(typeAllowsNull({ type: ["string", "null"] })).toBe(true);
    expect(typeAllowsNull({ type: ["string", "number"] })).toBe(false);
    expect(typeAllowsNull({ type: "string" })).toBe(false);
    expect(typeAllowsNull({ const: null })).toBe(true);
    expect(typeAllowsNull({ const: "value" })).toBe(false);
    expect(typeAllowsNull({ enum: ["a", null] })).toBe(true);
    expect(typeAllowsNull({ enum: ["a", "b"] })).toBe(false);
    expect(typeAllowsNull(undefined)).toBe(false);
    expect(typeAllowsNull(null)).toBe(false);
  });

  test("schemaAllowsNull looks into anyOf and oneOf branches", () => {
    expect(
      schemaAllowsNull({ anyOf: [{ type: "string" }, { type: "null" }] }),
    ).toBe(true);
    expect(
      schemaAllowsNull({ oneOf: [{ type: "string" }, { type: "null" }] }),
    ).toBe(true);
    expect(
      schemaAllowsNull({ anyOf: [{ type: "string" }, { type: "number" }] }),
    ).toBe(false);
    expect(schemaAllowsNull({ anyOf: [{ anyOf: [{ type: "null" }] }] })).toBe(
      true,
    );
    expect(schemaAllowsNull({ type: ["string", "null"] })).toBe(true);
    expect(schemaAllowsNull({ type: ["string"] })).toBe(false);
    expect(schemaAllowsNull(undefined)).toBe(false);
  });

  test("auto-allows a nullable null argument but denies a strict null", async () => {
    permissionMode.setMode("unrestricted");
    registerTestModTool("nullable_end_to_end", {
      parameters: nullableParameters,
    });

    const result = await classifyApprovals(
      [
        {
          toolCallId: "call_nullable_ok",
          toolName: "nullable_end_to_end",
          toolArgs: JSON.stringify({
            nullable: null,
            strict: "kept",
            union: null,
          }),
        },
        {
          toolCallId: "call_strict_null",
          toolName: "nullable_end_to_end",
          toolArgs: JSON.stringify({
            nullable: null,
            strict: null,
            union: null,
          }),
        },
      ],
      { requireArgsForAutoApprove: true, workingDirectory: "/tmp/project" },
    );

    expect(result.needsUserInput).toHaveLength(0);
    expect(
      result.autoAllowed.map((entry) => entry.approval.toolCallId),
    ).toEqual(["call_nullable_ok"]);
    expect(result.autoDenied).toHaveLength(1);
    expect(result.autoDenied[0]?.approval.toolCallId).toBe("call_strict_null");
    expect(result.autoDenied[0]?.missingRequiredArgs).toEqual(["strict"]);
  });
});
