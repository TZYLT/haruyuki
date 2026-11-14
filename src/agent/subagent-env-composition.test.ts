import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isMemoryWorkerSession } from "@/agent/subagents/memory-worker-session";
import {
  allocateSubagentName,
  resolveCreatedAgentName,
} from "@/agent/subagents/names";
import {
  composeSubagentChildEnv,
  resolveSubagentInheritedPrimaryRoot,
} from "@/agent/subagents/subagent-launcher";
import {
  HARUYUKI_MOD_CAPABILITY_PROFILE_ENV,
  PROVIDERS_ONLY_MOD_CAPABILITY_PROFILE,
} from "@/mods/capabilities";
import { HARUYUKI_DISABLE_MODS_ENV } from "@/mods/disable";
import { SUBAGENT_DEPTH_ENV } from "@/tools/subagent-tool-policy";
import {
  DREAM_RUN_ID_ENV,
  DREAM_TIER_ENV,
  SUBAGENT_NAME_ENV,
} from "@/utils/subagent-launch-marker";
import { TRANSCRIPT_ROOT_ENV } from "@/utils/transcript-paths";

const PARENT_ID = "agent-226cd814-09bf-4436-940e-aea9d91d14cb";
const PARENT_MEMORY_DIR = `/Users/someone/.haruyuki/agents/${PARENT_ID}/memory`;

describe("composeSubagentChildEnv", () => {
  test("memory workers suppress worker-side sync without marking other children as memory workers", () => {
    const worker = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: PARENT_ID,
      subagentType: "memory",
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });
    expect(isMemoryWorkerSession(worker)).toBe(true);
    expect(worker[HARUYUKI_MOD_CAPABILITY_PROFILE_ENV]).toBe(
      PROVIDERS_ONLY_MOD_CAPABILITY_PROFILE,
    );
    const other = composeSubagentChildEnv({
      parentProcessEnv: worker,
      parentAgentId: PARENT_ID,
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });
    expect(isMemoryWorkerSession(other)).toBe(false);
  });

  test("a child inherits the parent's MCP scope without changing its own identity", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HARUYUKI_AGENT_ID: "child-owned-agent-id" },
      parentAgentId: PARENT_ID,
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    // The scope is the spawning agent; the worker's own identity is untouched.
    expect(env.HARUYUKI_MCP_AGENT_ID).toBe(PARENT_ID);
    expect(env.HARUYUKI_AGENT_ID).toBe("child-owned-agent-id");
    expect(env.HARUYUKI_PARENT_AGENT_ID).toBe(PARENT_ID);
  });

  test("a nested child keeps the root MCP scope, not the intermediate agent", () => {
    const rootScope = "agent-root-scope";
    const child = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: rootScope,
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    expect(child.HARUYUKI_MCP_AGENT_ID).toBe(rootScope);

    // The intermediate child has no MCP servers of its own, so its own id is
    // never the scope its own children read.
    const grandchild = composeSubagentChildEnv({
      parentProcessEnv: {
        ...child,
        HARUYUKI_AGENT_ID: "intermediate-child-id",
      },
      parentAgentId: "intermediate-child-id",
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    expect(grandchild.HARUYUKI_MCP_AGENT_ID).toBe(rootScope);
    expect(grandchild.HARUYUKI_PARENT_AGENT_ID).toBe("intermediate-child-id");
  });

  test("a child without a parent agent gets no MCP scope at all", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HARUYUKI_MCP_AGENT_ID: "stale-scope" },
      parentAgentId: undefined,
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    expect(env.HARUYUKI_MCP_AGENT_ID).toBeUndefined();
  });

  test("memory subagents never inherit the parent's MCP scope", () => {
    for (const subagentType of ["memory", "reflection", "init"]) {
      const env = composeSubagentChildEnv({
        parentProcessEnv: { HARUYUKI_MCP_AGENT_ID: "stale-scope" },
        parentAgentId: PARENT_ID,
        subagentType,
        launchProfile: "memory-subagent",
        inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      });
      expect(env.HARUYUKI_MCP_AGENT_ID).toBeUndefined();
      expect(env.HARUYUKI_PARENT_AGENT_ID).toBe(PARENT_ID);
    }
  });
  test("a child's depth is its parent's depth plus one", () => {
    const child = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: PARENT_ID,
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    expect(child[SUBAGENT_DEPTH_ENV]).toBe("1");
  });

  test("root -> child -> grandchild counts 1 then 2", () => {
    const child = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: "agent-root",
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    expect(child[SUBAGENT_DEPTH_ENV]).toBe("1");

    const grandchild = composeSubagentChildEnv({
      parentProcessEnv: { ...child, HARUYUKI_AGENT_ID: "agent-child" },
      parentAgentId: "agent-child",
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    expect(grandchild[SUBAGENT_DEPTH_ENV]).toBe("2");
  });

  test("a launch with no parent agent writes no depth at all", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: undefined,
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    expect(env[SUBAGENT_DEPTH_ENV]).toBeUndefined();
  });

  test("memory subagents advance the depth like any other nested child", () => {
    for (const subagentType of ["memory", "reflection", "init"]) {
      const env = composeSubagentChildEnv({
        parentProcessEnv: { [SUBAGENT_DEPTH_ENV]: "1" },
        parentAgentId: PARENT_ID,
        subagentType,
        launchProfile: "memory-subagent",
        inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      });
      expect(env[SUBAGENT_DEPTH_ENV]).toBe("2");
    }
  });

  test("an unreadable inherited depth restarts the count at one", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { [SUBAGENT_DEPTH_ENV]: "not-a-depth" },
      parentAgentId: PARENT_ID,
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });
    expect(env[SUBAGENT_DEPTH_ENV]).toBe("1");
  });

  test("carries the reserved generated name through child creation", () => {
    const reservedName = allocateSubagentName("Bob");
    const env = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: PARENT_ID,
      launchProfile: "default",
      inheritedPrimaryRoot: null,
      subagentName: reservedName,
    });
    const createdName = resolveCreatedAgentName(
      undefined,
      true,
      env[SUBAGENT_NAME_ENV],
    );
    expect(createdName).toBe(reservedName);
    expect(createdName).not.toContain("shadow");
  });

  test("forwards a reserved name to a fresh child without leaking a parent's name", () => {
    const parentProcessEnv = { [SUBAGENT_NAME_ENV]: "Deckard (subagent)" };
    const options = {
      parentProcessEnv,
      parentAgentId: PARENT_ID,
      launchProfile: "default" as const,
      inheritedPrimaryRoot: null,
    };
    expect(
      composeSubagentChildEnv({ ...options, subagentName: "Joi (subagent)" })[
        SUBAGENT_NAME_ENV
      ],
    ).toBe("Joi (subagent)");
    // Forks and existing-agent launches have no reservation.
    expect(composeSubagentChildEnv(options)[SUBAGENT_NAME_ENV]).toBeUndefined();
    expect(parentProcessEnv[SUBAGENT_NAME_ENV]).toBe("Deckard (subagent)");
  });

  test("reflection subagents load only mod providers in the child process", () => {
    const parentProcessEnv: NodeJS.ProcessEnv = {
      HOME: "/home/user",
      [HARUYUKI_DISABLE_MODS_ENV]: "0",
    };
    const originalProcessValue =
      process.env[HARUYUKI_MOD_CAPABILITY_PROFILE_ENV];

    const env = composeSubagentChildEnv({
      parentProcessEnv,
      parentAgentId: PARENT_ID,
      subagentType: "reflection",
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env[HARUYUKI_MOD_CAPABILITY_PROFILE_ENV]).toBe(
      PROVIDERS_ONLY_MOD_CAPABILITY_PROFILE,
    );
    expect(env[HARUYUKI_DISABLE_MODS_ENV]).toBe("0");
    expect(
      parentProcessEnv[HARUYUKI_MOD_CAPABILITY_PROFILE_ENV],
    ).toBeUndefined();
    expect(process.env[HARUYUKI_MOD_CAPABILITY_PROFILE_ENV]).toBe(
      originalProcessValue,
    );
  });

  test("non-reflection subagents do not restrict mods by default", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HOME: "/home/user" },
      parentAgentId: PARENT_ID,
      subagentType: "general-purpose",
      launchProfile: "default",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env[HARUYUKI_DISABLE_MODS_ENV]).toBeUndefined();
    expect(env[HARUYUKI_MOD_CAPABILITY_PROFILE_ENV]).toBeUndefined();
    expect(env.HARUYUKI_SUBAGENT_LAUNCH).toBe("1");
  });

  test("normal subagent records parent identity without overriding memory dir", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HOME: "/home/user" },
      parentAgentId: PARENT_ID,
      launchProfile: "default",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env.HARUYUKI_PARENT_AGENT_ID).toBe(PARENT_ID);
    expect(env.HARUYUKI_CODE_AGENT_ROLE).toBe("subagent");
    // Default launch profile: MEMORY_DIR is NOT overridden to parent
    expect(env.MEMORY_DIR).toBeUndefined();
    expect(env.LETTA_MEMORY_DIR).toBeUndefined();
  });

  test("memory subagent with parent + primaryRoot sets parent marker and dir", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HOME: "/home/user" },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env.HARUYUKI_PARENT_AGENT_ID).toBe(PARENT_ID);
    expect(env.MEMORY_DIR).toBe(PARENT_MEMORY_DIR);
    expect(env.LETTA_MEMORY_DIR).toBe(PARENT_MEMORY_DIR);
    expect(env.HARUYUKI_CODE_AGENT_ROLE).toBe("subagent");
  });

  test("memory subagent receives a transcript-scoped scratchpad by default", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        HOME: "/home/user",
        [TRANSCRIPT_ROOT_ENV]: "/sandbox/transcripts",
      },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      subagentId: "subagent-123",
    });

    expect(env.HARUYUKI_SCRATCHPAD).toBe(
      join("/sandbox/transcripts", "background", "subagent-123"),
    );
  });

  test("memory subagent preserves an explicitly configured scratchpad", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        HARUYUKI_SCRATCHPAD: "/approved/scratchpad",
      },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env.HARUYUKI_SCRATCHPAD).toBe("/approved/scratchpad");
  });

  test("memory subagent with no primaryRoot keeps parent marker but clears dir", () => {
    // memfs disabled for parent — subagent knows its parent but has no
    // filesystem pointer. Its memory tool calls will error appropriately.
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        HOME: "/home/user",
        // Parent env happened to have stale MEMORY_DIR — must be cleared.
        MEMORY_DIR: "/stale/memory/dir",
      },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: null,
    });

    expect(env.HARUYUKI_PARENT_AGENT_ID).toBe(PARENT_ID);
    expect(env.MEMORY_DIR).toBeUndefined();
    expect(env.LETTA_MEMORY_DIR).toBeUndefined();
  });

  test("no parent ID → no parent ID marker, subagent fully self-scoped", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HOME: "/home/user" },
      parentAgentId: undefined,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env.HARUYUKI_PARENT_AGENT_ID).toBeUndefined();
    // Even in the memory-subagent profile with an inherited root, without a parent
    // ID the subagent shouldn't claim to operate on parent memory.
    // (We still set MEMORY_DIR here because that's the filesystem pointer
    // decision — the guard will still block cross-agent access because
    // there is no parent marker.)
    expect(env.MEMORY_DIR).toBe(PARENT_MEMORY_DIR);
  });

  test("normal subagent preserves parent's pre-existing MEMORY_DIR", () => {
    // If the developer sourced a .envrc or otherwise had MEMORY_DIR in
    // their listener env, default-profile subagents shouldn't clobber it —
    // they have no opinion about where the fs root should be.
    const existingMemoryDir = "/existing/memory/dir";
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        HOME: "/home/user",
        MEMORY_DIR: existingMemoryDir,
      },
      parentAgentId: PARENT_ID,
      launchProfile: "default",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env.MEMORY_DIR).toBe(existingMemoryDir);
  });

  test("memory subagent overrides parent's pre-existing MEMORY_DIR", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        HOME: "/home/user",
        MEMORY_DIR: "/stale/memory/dir",
        LETTA_MEMORY_DIR: "/stale/memory/dir",
      },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env.MEMORY_DIR).toBe(PARENT_MEMORY_DIR);
    expect(env.LETTA_MEMORY_DIR).toBe(PARENT_MEMORY_DIR);
  });

  test("memory subagent memoryScope overrides inherited primary root", () => {
    const worktreeDir = `/Users/someone/.haruyuki/agents/${PARENT_ID}/memory-worktrees/reflection-123`;
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        HOME: "/home/user",
        MEMORY_DIR: "/stale/memory/dir",
      },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      memoryScope: {
        primaryRoot: worktreeDir,
        writableRoots: [worktreeDir],
      },
    });

    expect(env.MEMORY_DIR).toBe(worktreeDir);
    expect(env.LETTA_MEMORY_DIR).toBe(worktreeDir);
  });

  test("transcriptPath is forwarded as TRANSCRIPT_PATH env var when set", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HOME: "/home/user" },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      transcriptPath: "/tmp/payload-auto-abc123.json",
    });

    expect(env.TRANSCRIPT_PATH).toBe("/tmp/payload-auto-abc123.json");
  });

  test("TRANSCRIPT_PATH not set when transcriptPath omitted", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HOME: "/home/user" },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env.TRANSCRIPT_PATH).toBeUndefined();
  });

  test("TRANSCRIPT_PATH not set when transcriptPath is null", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HOME: "/home/user" },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      transcriptPath: null,
    });

    expect(env.TRANSCRIPT_PATH).toBeUndefined();
  });

  test("API key + base URL forwarded when provided", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: { HOME: "/home/user" },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      inheritedApiKey: "sk-test-key",
      inheritedBaseUrl: "https://api.example.com",
    });

    expect(env.LETTA_API_KEY).toBe("sk-test-key");
    expect(env.LETTA_BASE_URL).toBe("https://api.example.com");
  });

  test("local backend mode is forwarded explicitly to child process env", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        HOME: "/home/user",
        HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL: "0",
      },
      backendMode: "local",
      localBackendStorageDir: "/tmp/lc-local-backend",
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });

    expect(env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL).toBe("1");
    expect(env.LETTA_LOCAL_BACKEND_DIR).toBe("/tmp/lc-local-backend");
  });

  test("missing API key + base URL preserves parent env values", () => {
    // When auth resolution returns null/undefined, we shouldn't clobber
    // whatever the parent had (could be legitimately set by user).
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        LETTA_API_KEY: "sk-parent-key",
        LETTA_BASE_URL: "https://parent.example.com",
      },
      parentAgentId: PARENT_ID,
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      inheritedApiKey: null,
      inheritedBaseUrl: null,
    });

    expect(env.LETTA_API_KEY).toBe("sk-parent-key");
    expect(env.LETTA_BASE_URL).toBe("https://parent.example.com");
  });

  test("HARUYUKI_CODE_AGENT_ROLE is always 'subagent' regardless of launch profile", () => {
    for (const launchProfile of [
      "memory-subagent",
      "default",
      undefined,
    ] as const) {
      const env = composeSubagentChildEnv({
        parentProcessEnv: {},
        parentAgentId: PARENT_ID,
        launchProfile,
        inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      });
      expect(env.HARUYUKI_CODE_AGENT_ROLE).toBe("subagent");
    }
  });

  test("parent process env is inherited (HOME, PATH, etc.)", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: {
        HOME: "/home/user",
        PATH: "/usr/bin:/bin",
        CUSTOM_VAR: "preserved",
      },
      parentAgentId: PARENT_ID,
      launchProfile: "default",
      inheritedPrimaryRoot: null,
    });

    expect(env.HOME).toBe("/home/user");
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.CUSTOM_VAR).toBe("preserved");
  });

  test("a dream launch carries the run id and tier into the child", () => {
    const env = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: PARENT_ID,
      subagentType: "dream",
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      usageSource: "dream",
      usageRunId: "run-123",
      dreamTier: "tidy",
    });

    expect(env[DREAM_RUN_ID_ENV]).toBe("run-123");
    expect(env[DREAM_TIER_ENV]).toBe("tidy");
    expect(env.HARUYUKI_USAGE_SOURCE).toBe("dream");
  });

  test("a non-dream or nested launch never inherits the dream context", () => {
    const reflection = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: PARENT_ID,
      subagentType: "reflection",
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      usageSource: "reflection",
      usageRunId: "reflection-123",
      dreamTier: "tidy",
    });
    expect(reflection[DREAM_RUN_ID_ENV]).toBeUndefined();
    expect(reflection[DREAM_TIER_ENV]).toBeUndefined();

    const dream = composeSubagentChildEnv({
      parentProcessEnv: {},
      parentAgentId: PARENT_ID,
      subagentType: "dream",
      launchProfile: "memory-subagent",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      usageSource: "dream",
      usageRunId: "run-123",
      dreamTier: "think",
    });
    const nested = composeSubagentChildEnv({
      parentProcessEnv: dream,
      parentAgentId: PARENT_ID,
      launchProfile: "default",
      inheritedPrimaryRoot: PARENT_MEMORY_DIR,
    });
    expect(nested[DREAM_RUN_ID_ENV]).toBeUndefined();
    expect(nested[DREAM_TIER_ENV]).toBeUndefined();
  });
});

describe("resolveSubagentInheritedPrimaryRoot", () => {
  test("uses the local backend MemFS root for local backend parent agents", () => {
    expect(
      resolveSubagentInheritedPrimaryRoot({
        backendMode: "local",
        parentAgentId: PARENT_ID,
        inheritedPrimaryRoot: "/Users/someone/.haruyuki/agents/stale/memory",
        localBackendStorageDir: "/tmp/lc-local-backend",
      }),
    ).toBe(join("/tmp/lc-local-backend", "memfs", PARENT_ID, "memory"));
  });

  test("keeps the resolved remote MemFS root for API backend agents", () => {
    expect(
      resolveSubagentInheritedPrimaryRoot({
        backendMode: "api",
        parentAgentId: PARENT_ID,
        inheritedPrimaryRoot: PARENT_MEMORY_DIR,
      }),
    ).toBe(PARENT_MEMORY_DIR);
  });
});
