import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type SharedReminderContext,
  sharedReminderProviders,
} from "@/reminders/engine";
import { createSharedReminderState } from "@/reminders/state";
import {
  runOutsideRuntimeContext,
  runWithRuntimeContext,
} from "@/runtime-context";
import type { RuntimeExecutionSettings } from "@/runtime-execution-settings";

const ENV_KEYS = [
  "HARUYUKI_HOME",
  "HOME",
  "USERPROFILE",
  "HARUYUKI_PARENT_AGENT_ID",
  "HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL",
  "LETTA_LOCAL_BACKEND_DIR",
] as const;

const originalEnv = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof ENV_KEYS)[number], string | undefined>;

const tempRoots: string[] = [];

function useTempHome(): string {
  const root = mkdtempSync(join(tmpdir(), "haruyuki-parent-reminder-"));
  tempRoots.push(root);
  process.env.HARUYUKI_HOME = root;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.HARUYUKI_PARENT_AGENT_ID;
  delete process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL;
  delete process.env.LETTA_LOCAL_BACKEND_DIR;
  return root;
}

function createMemoryDir(home: string, agentId: string): string {
  const dir = join(home, "agents", agentId, "memory");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeCtx(): SharedReminderContext {
  return {
    mode: "headless-one-shot",
    agent: {
      id: "agent-child",
      name: "Child",
      description: null,
      lastRunAt: null,
      conversationId: "conv-child",
    },
    state: createSharedReminderState(),
    systemInfoReminderEnabled: true,
    skillSources: [],
    workingDirectory: tmpdir(),
  };
}

async function buildAgentInfoReminderText(): Promise<string | null> {
  const provider = sharedReminderProviders["agent-info"];
  return runOutsideRuntimeContext(() => provider(makeCtx()));
}

function executionSettings(
  overrides: Partial<RuntimeExecutionSettings> = {},
): RuntimeExecutionSettings {
  return {
    allowed_tools: [],
    disallowed_tools: [],
    disable_memory_guard: false,
    ...overrides,
  };
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root && existsSync(root))
      rmSync(root, { recursive: true, force: true });
  }
});

describe("agent-info reminder parent memory pointer", () => {
  test("passes HARUYUKI_PARENT_AGENT_ID from the execution env", async () => {
    const home = useTempHome();
    const parentId = "agent-parent-env";
    const memoryDir = createMemoryDir(home, parentId);
    process.env.HARUYUKI_PARENT_AGENT_ID = parentId;

    const text = await buildAgentInfoReminderText();

    expect(text).toBeString();
    expect(text).toContain("Parent memory");
    expect(text).toContain(parentId);
    expect(text).toContain(memoryDir);
    expect(text).toContain("Read and Glob");
    expect(text).toContain("do not use Bash");
  });

  test("reads the parent id from this turn's runtime execution settings", async () => {
    const home = useTempHome();
    const parentId = "agent-parent-scoped";
    const memoryDir = createMemoryDir(home, parentId);
    // A stale ambient value must not win over the scoped one; the settings
    // loader deletes and re-sets the variable per turn.
    process.env.HARUYUKI_PARENT_AGENT_ID = "agent-parent-stale";

    const provider = sharedReminderProviders["agent-info"];
    const text = await runWithRuntimeContext(
      { executionSettings: executionSettings({ parent_agent_id: parentId }) },
      () => provider(makeCtx()),
    );

    expect(text).toBeString();
    expect(text).toContain(parentId);
    expect(text).toContain(memoryDir);
    expect(text).not.toContain("agent-parent-stale");
  });

  test("omits the pointer when no parent agent is in scope", async () => {
    useTempHome();

    const text = await buildAgentInfoReminderText();

    expect(text).toBeString();
    expect(text).not.toContain("Parent memory");
  });

  test("omits the pointer when the parent memory directory is missing", async () => {
    const home = useTempHome();
    const parentId = "agent-parent-absent";
    process.env.HARUYUKI_PARENT_AGENT_ID = parentId;
    // Home exists, the parent's memory tree does not.
    mkdirSync(join(home, "agents", parentId), { recursive: true });

    const text = await buildAgentInfoReminderText();

    expect(text).toBeString();
    expect(text).not.toContain("Parent memory");
  });
});
