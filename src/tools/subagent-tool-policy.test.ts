import { describe, expect, test } from "bun:test";
import type { SubagentConfig } from "@/agent/subagents";
import { buildSubagentArgs } from "@/agent/subagents/manager";
import {
  buildSubagentToolPolicyArgs,
  canSpawnSubagentsAtDepth,
  filterSubagentToolNames,
  MAX_SUBAGENT_DEPTH,
  resolveSubagentDepth,
  resolveSubagentHarnessTools,
  SUBAGENT_DEPTH_ENV,
  SUBAGENT_SPAWN_TOOL_NAMES,
  type SubagentHarnessToolConfig,
  withSubagentDepthNotice,
} from "@/tools/subagent-tool-policy";

describe("subagent depth policy", () => {
  test("root and child may spawn, a grandchild may not", () => {
    expect(canSpawnSubagentsAtDepth(0)).toBe(true);
    expect(canSpawnSubagentsAtDepth(1)).toBe(true);
    expect(MAX_SUBAGENT_DEPTH).toBe(2);
    expect(canSpawnSubagentsAtDepth(2)).toBe(false);
    expect(canSpawnSubagentsAtDepth(3)).toBe(false);
  });

  test("depth comes from the env and anything unusable falls back to root", () => {
    expect(resolveSubagentDepth({})).toBe(0);
    expect(resolveSubagentDepth(undefined)).toBe(0);
    expect(resolveSubagentDepth({ [SUBAGENT_DEPTH_ENV]: "0" })).toBe(0);
    expect(resolveSubagentDepth({ [SUBAGENT_DEPTH_ENV]: "1" })).toBe(1);
    expect(resolveSubagentDepth({ [SUBAGENT_DEPTH_ENV]: " 2 " })).toBe(2);
    for (const raw of ["", " ", "two", "-1", "1.5", "NaN", "Infinity"]) {
      expect(resolveSubagentDepth({ [SUBAGENT_DEPTH_ENV]: raw })).toBe(0);
    }
  });

  test("an allowlist keeps its order and loses only the spawning tool", () => {
    const names = ["Bash", "Read", "Task", "Agent", "Edit"];

    expect(filterSubagentToolNames(names, 0)).toEqual(names);
    expect(filterSubagentToolNames(names, 1)).toEqual(names);
    expect(filterSubagentToolNames(names, 2)).toEqual(["Bash", "Read", "Edit"]);
    // The caller's array is not mutated.
    expect(names).toHaveLength(5);
  });

  test("the limit notice only appears at the limit", () => {
    const prompt = "Do the thing.";
    expect(withSubagentDepthNotice(prompt, 1)).toBe(prompt);
    const gated = withSubagentDepthNotice(prompt, 2);
    expect(gated.startsWith(prompt)).toBe(true);
    expect(gated).toContain("cannot spawn subagents");
    expect(gated).toContain("(2)");
    expect(gated).toContain("Task");
  });
});

describe("buildSubagentToolPolicyArgs", () => {
  const base = {
    parentDisallowedTools: [] as string[],
    childDepth: 1,
  };

  test("an allowlist is narrowed in --tools at the limit", () => {
    expect(
      buildSubagentToolPolicyArgs({
        ...base,
        allowedTools: ["Bash", "Task", "Read"],
        childDepth: 2,
      }),
    ).toEqual(["--tools", "Bash,Read"]);
    expect(
      buildSubagentToolPolicyArgs({
        ...base,
        allowedTools: ["Bash", "Task", "Read"],
      }),
    ).toEqual(["--tools", "Bash,Task,Read"]);
  });

  test("caller extras join the allowlist before it is gated", () => {
    expect(
      buildSubagentToolPolicyArgs({
        ...base,
        allowedTools: ["Bash"],
        extraTools: ["Task", "MessageChannel"],
        childDepth: 2,
      }),
    ).toEqual(["--tools", "Bash,MessageChannel"]);
  });

  test('allowedTools "all" is narrowed by denial instead of --tools', () => {
    expect(
      buildSubagentToolPolicyArgs({
        ...base,
        allowedTools: "all",
        childDepth: 2,
      }),
    ).toEqual(["--disallowedTools", "Task,Agent"]);
    expect(
      buildSubagentToolPolicyArgs({ ...base, allowedTools: "all" }),
    ).toEqual([]);
  });

  test("the parent's denials survive and are deduped", () => {
    expect(
      buildSubagentToolPolicyArgs({
        allowedTools: "all",
        parentDisallowedTools: ["Bash(rm:-rf)", "Task"],
        childDepth: 2,
      }),
    ).toEqual(["--disallowedTools", "Bash(rm:-rf),Task,Agent"]);
  });

  test("an empty configured list stays empty even with caller extras", () => {
    expect(
      buildSubagentToolPolicyArgs({
        ...base,
        allowedTools: [],
        extraTools: ["Bash"],
        childDepth: 2,
      }),
    ).toEqual([]);
  });
});

// `manager.ts` has no `manager.test.ts` (its args builder is covered by
// `subagent-model-resolution.test.ts` / `subagent-resume.test.ts`), so the
// depth-gating behaviour is asserted here, through the real `buildSubagentArgs`.
describe("buildSubagentArgs depth gating", () => {
  const config: SubagentConfig = {
    name: "general-purpose",
    description: "test",
    systemPrompt: "test prompt",
    allowedTools: "all",
    skills: [],
    fork: false,
    launchProfile: "default",
  };

  function withParentDepth(depth: string | undefined, run: () => string[]) {
    const previous = process.env[SUBAGENT_DEPTH_ENV];
    if (depth === undefined) delete process.env[SUBAGENT_DEPTH_ENV];
    else process.env[SUBAGENT_DEPTH_ENV] = depth;
    try {
      return run();
    } finally {
      if (previous === undefined) delete process.env[SUBAGENT_DEPTH_ENV];
      else process.env[SUBAGENT_DEPTH_ENV] = previous;
    }
  }

  function disallowedValue(args: string[]): string {
    const index = args.indexOf("--disallowedTools");
    return index === -1 ? "" : (args[index + 1] ?? "");
  }

  test("a child at the limit denies the spawning tool", () => {
    const args = withParentDepth("1", () =>
      buildSubagentArgs("general-purpose", config, null, "hello"),
    );

    expect(args).toContain("--disallowedTools");
    const denied = disallowedValue(args).split(",");
    for (const name of SUBAGENT_SPAWN_TOOL_NAMES) {
      expect(denied).toContain(name);
    }
    expect(args).not.toContain("--tools");
  });

  test("a child below the limit keeps the spawning tool", () => {
    const args = withParentDepth(undefined, () =>
      buildSubagentArgs("general-purpose", config, null, "hello"),
    );
    const denied = disallowedValue(args);
    for (const name of SUBAGENT_SPAWN_TOOL_NAMES) {
      expect(denied).not.toContain(name);
    }
  });

  test("an allowlist loses the spawning tool only at the limit", () => {
    const scoped = { ...config, allowedTools: ["Bash", "Task", "Read"] };

    const gated = withParentDepth("1", () =>
      buildSubagentArgs("general-purpose", scoped, null, "hello"),
    );
    const gatedTools = gated[gated.indexOf("--tools") + 1]?.split(",");
    expect(gatedTools).toEqual(["Bash", "Read"]);

    const open = withParentDepth(undefined, () =>
      buildSubagentArgs("general-purpose", scoped, null, "hello"),
    );
    const openTools = open[open.indexOf("--tools") + 1]?.split(",");
    expect(openTools).toEqual(["Bash", "Task", "Read"]);
  });
});

// The harness adds these names on top of a child's configured tool list, so
// they are the only way a subagent gets the spawning tool or a way to reach its
// parent. `Agent` is the model-facing spelling; the child CLI canonicalizes it
// back to the internal `Task`.
describe("resolveSubagentHarnessTools", () => {
  const generalPurpose: SubagentHarnessToolConfig = {
    allowedTools: ["Bash", "Read"],
    launchProfile: "default",
  };

  function withParentDepth(depth: string | undefined, run: () => string[]) {
    const previous = process.env[SUBAGENT_DEPTH_ENV];
    if (depth === undefined) delete process.env[SUBAGENT_DEPTH_ENV];
    else process.env[SUBAGENT_DEPTH_ENV] = depth;
    try {
      return run();
    } finally {
      if (previous === undefined) delete process.env[SUBAGENT_DEPTH_ENV];
      else process.env[SUBAGENT_DEPTH_ENV] = previous;
    }
  }

  test("a full-capability child may spawn while depth allows it", () => {
    expect(
      resolveSubagentHarnessTools("general-purpose", generalPurpose, 1),
    ).toEqual(["SendAgentMessage", "Agent"]);
    expect(
      resolveSubagentHarnessTools("general-purpose", generalPurpose, 2),
    ).toEqual(["SendAgentMessage"]);
  });

  test("the spawning tool is named the way the model sees it", () => {
    const tools = resolveSubagentHarnessTools(
      "general-purpose",
      generalPurpose,
      1,
    );
    expect(tools).toContain("Agent");
    expect(tools).not.toContain("Task");
  });

  test("a restricted type may message its parent but not spawn", () => {
    const recall: SubagentHarnessToolConfig = {
      allowedTools: ["Read", "Bash"],
      launchProfile: "default",
    };
    expect(resolveSubagentHarnessTools("recall", recall, 1)).toEqual([
      "SendAgentMessage",
    ]);
  });

  test("memory-profile workers get neither tool", () => {
    const memory: SubagentHarnessToolConfig = {
      allowedTools: "all",
      launchProfile: "memory-subagent",
    };
    expect(resolveSubagentHarnessTools("memory", memory, 1)).toEqual([]);
    expect(resolveSubagentHarnessTools("reflection", memory, 0)).toEqual([]);
  });

  test("fork (tools: all) gets Agent below the limit and loses it at it", () => {
    const fork: SubagentHarnessToolConfig = {
      allowedTools: "all",
      launchProfile: "default",
    };
    expect(resolveSubagentHarnessTools("fork", fork, 1)).toContain("Agent");
    expect(resolveSubagentHarnessTools("fork", fork, 2)).toEqual([
      "SendAgentMessage",
    ]);
  });

  test("the default child depth is this process's marker plus one", () => {
    expect(
      withParentDepth(undefined, () =>
        resolveSubagentHarnessTools("general-purpose", generalPurpose),
      ),
    ).toEqual(["SendAgentMessage", "Agent"]);
    expect(
      withParentDepth("1", () =>
        resolveSubagentHarnessTools("general-purpose", generalPurpose),
      ),
    ).toEqual(["SendAgentMessage"]);
  });
});
