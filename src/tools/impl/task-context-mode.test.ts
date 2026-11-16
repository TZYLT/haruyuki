import { afterEach, describe, expect, test } from "bun:test";
import { setConversationId, setCurrentAgentId } from "@/agent/context";
import { __testSetBackend, type Backend } from "@/backend";
import { launchSubagent } from "@/tools/impl/task";
import TaskSchema from "@/tools/schemas/Task.json";
import {
  resolveTaskContextMode,
  type TaskContextMode,
} from "./task-context-mode";

interface RecordedFork {
  conversationId: string;
  options?: Record<string, unknown>;
}

type LaunchArgs = Parameters<typeof launchSubagent>[0];

let forkCalls: RecordedFork[] = [];

/**
 * Install a backend whose fork records the call, then throws. The throw is the
 * assertion seam: the launch stops after the fork decision, so no worker child
 * process is ever spawned (the only thing this test cannot fake here).
 */
function installForkBackend(): void {
  forkCalls = [];
  __testSetBackend({
    capabilities: { localMemfs: false },
    forkConversation: async (
      conversationId: string,
      options?: Record<string, unknown>,
    ) => {
      forkCalls.push({ conversationId, options });
      throw new Error("fork fixture stops the launch before a worker spawns");
    },
    retrieveConversation: async (id: string) => ({
      id,
      agent_id: "agent-parent",
    }),
  } as unknown as Backend);
}

function launchFork(
  args: Omit<LaunchArgs, "subagent_type" | "prompt" | "description">,
) {
  return launchSubagent({
    subagent_type: "fork",
    prompt: "Continue the task",
    description: "Context mode check",
    ...args,
  });
}

afterEach(() => {
  __testSetBackend(null);
  setCurrentAgentId(null);
  setConversationId(null);
});

describe("resolveTaskContextMode", () => {
  test("defaults an omitted mode to inherited-history", () => {
    expect(resolveTaskContextMode(undefined)).toEqual({
      mode: "inherited-history",
    });
    expect(resolveTaskContextMode(null)).toEqual({ mode: "inherited-history" });
  });

  test("accepts both Task fork modes", () => {
    expect(resolveTaskContextMode("inherited-history")).toEqual({
      mode: "inherited-history",
    });
    expect(resolveTaskContextMode("inherited-context")).toEqual({
      mode: "inherited-context",
    });
  });

  test("rejects standalone, which no Task launch can use", () => {
    const resolution = resolveTaskContextMode("standalone");
    expect("error" in resolution).toBe(true);
    if ("error" in resolution) {
      expect(resolution.error).toContain("standalone");
      expect(resolution.error).toContain("inherited-context");
    }
  });

  test.each(["bogus", "", 42, {}])("rejects an unknown mode (%p)", (value) => {
    const resolution = resolveTaskContextMode(value);
    expect("error" in resolution).toBe(true);
    if ("error" in resolution) {
      expect(resolution.error).toContain("context_mode must be one of");
    }
  });
});

describe("Task schema context_mode", () => {
  const schema = TaskSchema as {
    properties?: Record<
      string,
      { type?: string; enum?: string[]; description?: string }
    >;
    required?: string[];
  };
  const contextMode = schema.properties?.context_mode;

  test("declares the two fork modes as a string enum", () => {
    expect(contextMode?.type).toBe("string");
    expect(contextMode?.enum).toEqual([
      "inherited-history",
      "inherited-context",
    ]);
  });

  test("describes the fork-only effect and the unavailable standalone mode", () => {
    expect(contextMode?.description).toContain("fork");
    expect(contextMode?.description).toContain("every other launch ignores it");
    expect(contextMode?.description).toContain("standalone");
  });

  test("stays optional", () => {
    expect(schema.required).toEqual(["description", "prompt", "subagent_type"]);
  });

  test("every schema value resolves without an error", () => {
    const modes = (contextMode?.enum ?? []) as TaskContextMode[];
    for (const mode of modes) {
      const resolution = resolveTaskContextMode(mode);
      expect("error" in resolution).toBe(false);
      if ("mode" in resolution) expect(resolution.mode).toBe(mode);
    }
  });
});

describe("launchSubagent context_mode", () => {
  test("passes inherited-context to the parent-conversation fork", async () => {
    installForkBackend();
    setCurrentAgentId("agent-parent");
    setConversationId("conv-parent");

    const result = await launchFork({ context_mode: "inherited-context" });

    expect(result.success).toBe(false);
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]).toMatchObject({
      conversationId: "conv-parent",
      options: {
        hidden: true,
        origin: "background",
        contextMode: "inherited-context",
      },
    });
  });

  test("makes the inherited-history default explicit", async () => {
    installForkBackend();
    setCurrentAgentId("agent-parent");
    setConversationId("conv-parent");

    await launchFork({});

    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]?.options?.contextMode).toBe("inherited-history");
  });

  test("accepts inherited-history as an explicit value", async () => {
    installForkBackend();
    setCurrentAgentId("agent-parent");
    setConversationId("conv-parent");

    await launchFork({ context_mode: "inherited-history" });

    expect(forkCalls[0]?.options?.contextMode).toBe("inherited-history");
  });

  test("rejects standalone before forking", async () => {
    installForkBackend();

    const result = await launchFork({ context_mode: "standalone" as never });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain("standalone");
    expect(forkCalls).toHaveLength(0);
  });

  test("rejects an unknown mode before forking", async () => {
    installForkBackend();

    const result = await launchFork({ context_mode: "inherited" as never });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("context_mode must be one of");
    }
    expect(forkCalls).toHaveLength(0);
  });

  test("is ignored by a non-fork launch that combines agent_id and conversation_id", async () => {
    installForkBackend();
    setCurrentAgentId("agent-parent");
    setConversationId("conv-parent");

    // `custom` is a prepared-conversation launch (fork: false). The mismatched
    // agent_id stops the launch at its normal ownership check, after
    // context_mode was accepted and without ever forking.
    const result = await launchSubagent({
      subagent_type: "custom",
      agent_id: "agent-other",
      conversation_id: "conv-child",
      prompt: "Continue",
      description: "Prepared worker",
      context_mode: "inherited-context",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("does not own the child conversation");
      expect(result.error).not.toContain("context_mode");
    }
    expect(forkCalls).toHaveLength(0);
  });

  test("does not bypass the deploy-existing rejection for fork", async () => {
    installForkBackend();

    const result = await launchSubagent({
      subagent_type: "fork",
      agent_id: "agent-existing",
      prompt: "Continue",
      description: "Fork deploy",
      context_mode: "inherited-context",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("general-purpose");
    }
    expect(forkCalls).toHaveLength(0);
  });
});
