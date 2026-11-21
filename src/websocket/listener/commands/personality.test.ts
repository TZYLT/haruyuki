/**
 * `agent_personality_apply` handler (W4, P-13).
 *
 * The real `applyPersonalityToMemory` rewrites a git-backed memory repo, so it is
 * replaced here through the handler's own dependency seam
 * (`context.applyPersonality`), not through `mock.module`: a module mock in Bun
 * is process-global and would leak into every other listener test in the worker
 * (AGENTS.md §Test mock isolation). `HARUYUKI_HOME` still points at a temp
 * directory so nothing can reach the operator's real `~/.haruyuki`.
 *
 * What is covered: the five accepted presets, the five-value `reason`
 * vocabulary and its triggers (`unknown_personality`, `memfs_disabled`,
 * `dirty_worktree`, `busy`, `apply_failed`), the D-4 lock placement, and the
 * success shape (`changed` / `applied` / `requires_recompile`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import type { ApplyPersonalityToMemoryResult } from "@/agent/personality";
import { getPersonalityOption } from "@/agent/personality-presets";
import type {
  AgentPersonalityApplyCommand,
  AgentPersonalityApplyResponseMessage,
} from "@/types/personality-protocol";
import {
  classifyPersonalityApplyError,
  handlePersonalityCommand,
  isAgentPersonalityPresetId,
  type PersonalityProtocolCommandContext,
} from "./personality";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

const AGENT = "agent-personality";
const FIVE_PRESETS = ["memo", "tutorial", "blank", "linus", "kawaii"] as const;

const previousHome = process.env.HOME;
const previousHaruyukiHome = process.env.HARUYUKI_HOME;

let testHome: string;
let sent: AgentPersonalityApplyResponseMessage[];
let pending: Promise<void>[];

beforeEach(async () => {
  testHome = await mkdtemp(join(tmpdir(), "hryk-personality-"));
  process.env.HARUYUKI_HOME = testHome;
  process.env.HOME = testHome;
  sent = [];
  pending = [];
});

afterEach(async () => {
  // Drain every detached task so the module-level lock is released before the
  // next test; a leaked one would answer `busy` for reasons the test never set.
  await Promise.all(pending);
  pending = [];
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  await rm(testHome, { recursive: true, force: true });
});

function command(
  overrides: Partial<AgentPersonalityApplyCommand> = {},
): AgentPersonalityApplyCommand {
  return {
    type: "agent_personality_apply",
    request_id: "req-1",
    agent_id: AGENT,
    personality: "linus",
    ...overrides,
  };
}

/** Collect the frames the handler sends, ignoring the socket itself. */
const safeSocketSend: SafeSocketSend = ((_socket, payload) => {
  sent.push(payload as AgentPersonalityApplyResponseMessage);
  return true;
}) as SafeSocketSend;

/** Run the detached body eagerly and keep its promise for `afterEach`. */
const runDetachedListenerTask: RunDetachedListenerTask = (_name, task) => {
  pending.push(task());
};

function result(
  overrides: Partial<ApplyPersonalityToMemoryResult> = {},
): ApplyPersonalityToMemoryResult {
  return {
    changed: true,
    personality: getPersonalityOption("linus"),
    personaRelativePath: "persona.md",
    humanRelativePath: "human.md",
    commitMessage: "chore(personality): switch to Linus",
    ...overrides,
  };
}

function apply(
  overrides: {
    isMemfsEnabled?: (agentId: string) => boolean;
    applyPersonality?: PersonalityProtocolCommandContext["applyPersonality"];
  } = {},
  overridesCommand: Partial<AgentPersonalityApplyCommand> = {},
): boolean {
  const context: PersonalityProtocolCommandContext = {
    socket: {} as WebSocket,
    safeSocketSend,
    runDetachedListenerTask,
    isMemfsEnabled: overrides.isMemfsEnabled ?? (() => true),
    applyPersonality:
      overrides.applyPersonality ?? (async () => result({ changed: false })),
  };
  return handlePersonalityCommand(command(overridesCommand), context);
}

/** Dispatch, then wait for the detached body to finish. */
async function applyAndSettle(
  overrides: Parameters<typeof apply>[0] = {},
  overridesCommand: Partial<AgentPersonalityApplyCommand> = {},
): Promise<AgentPersonalityApplyResponseMessage> {
  // Reset first: several cases dispatch more than one frame to prove the lock
  // is released, and each wants only the frame it caused.
  sent.splice(0);
  const claimed = apply(overrides, overridesCommand);
  expect(claimed).toBe(true);
  await Promise.all(pending.splice(0));
  expect(sent).toHaveLength(1);
  return sent[0] as AgentPersonalityApplyResponseMessage;
}

describe("isAgentPersonalityPresetId", () => {
  test("accepts exactly the five create_agent presets", () => {
    for (const preset of FIVE_PRESETS) {
      expect(isAgentPersonalityPresetId(preset)).toBe(true);
    }
    // The wider `PersonalityId` presets are not in the create_agent set.
    for (const wider of ["coding", "claude", "codex", "", "MEMO"]) {
      expect(isAgentPersonalityPresetId(wider)).toBe(false);
    }
  });
});

describe("handlePersonalityCommand dispatch", () => {
  test("ignores frames of another command family", () => {
    expect(
      handlePersonalityCommand(
        { type: "usage_aggregate", request_id: "r", agent_id: AGENT },
        {
          socket: {} as WebSocket,
          safeSocketSend,
          runDetachedListenerTask,
          isMemfsEnabled: () => true,
          applyPersonality: async () => result(),
        },
      ),
    ).toBe(false);
    expect(sent).toHaveLength(0);
    expect(pending).toHaveLength(0);
  });

  test("answers synchronously with a boolean claim", () => {
    // The listener dispatch is synchronous by contract: a non-boolean here (or
    // a Promise) would break the router's `if (handler(...)) { return; }` chain.
    const claimed = apply();
    expect(claimed).toBe(true);
    expect(typeof claimed).toBe("boolean");
  });
});

describe("agent_personality_apply success shape", () => {
  test("each of the five presets reaches applyPersonalityToMemory", async () => {
    const seen: string[] = [];
    for (const [index, preset] of FIVE_PRESETS.entries()) {
      const response = await applyAndSettle(
        {
          applyPersonality: async (params) => {
            seen.push(params.personalityId);
            return result({ changed: true });
          },
        },
        { request_id: `req-${index}`, personality: preset },
      );
      expect(response.success).toBe(true);
      expect(response.request_id).toBe(`req-${index}`);
    }
    expect(seen).toEqual([...FIVE_PRESETS]);
  });

  test("a real rewrite is changed, not applied, and needs a recompile", async () => {
    const response = await applyAndSettle({
      applyPersonality: async () => result({ changed: true }),
    });

    expect(response).toEqual({
      type: "agent_personality_apply_response",
      request_id: "req-1",
      success: true,
      // The commit was written…
      changed: true,
      // …but the frozen prefix still holds the old persona…
      applied: false,
      // …and the local-memfs branch only registers, so a recompile applies it.
      requires_recompile: true,
    });
    expect(response.reason).toBeUndefined();
  });

  test("a no-op switch is already in effect and needs no recompile", async () => {
    const response = await applyAndSettle({
      applyPersonality: async () => result({ changed: false }),
    });

    expect(response.success).toBe(true);
    expect(response.changed).toBe(false);
    expect(response.applied).toBe(true);
    expect(response.requires_recompile).toBe(false);
  });

  test("passes the command's agent id, not a runtime default", async () => {
    let received: { agentId: string; personalityId: string } | undefined;
    await applyAndSettle(
      {
        applyPersonality: async (params) => {
          received = params;
          return result({ changed: true });
        },
      },
      { agent_id: "another-agent", personality: "kawaii" },
    );

    expect(received).toEqual({
      agentId: "another-agent",
      personalityId: "kawaii",
    });
  });
});

describe("agent_personality_apply reason vocabulary", () => {
  test("an unknown preset answers unknown_personality before touching memfs", async () => {
    let memfsChecked = false;
    let applied = false;
    const response = await applyAndSettle(
      {
        isMemfsEnabled: () => {
          memfsChecked = true;
          return false;
        },
        applyPersonality: async () => {
          applied = true;
          return result();
        },
      },
      { personality: "coding" },
    );

    expect(response.success).toBe(false);
    expect(response.reason).toBe("unknown_personality");
    // Precedence: the typo is reported as such, even on a memfs-disabled agent.
    expect(memfsChecked).toBe(false);
    expect(applied).toBe(false);
    expect(response.error).toContain("coding");
  });

  test("memfs disabled answers memfs_disabled and never applies", async () => {
    let applied = false;
    const response = await applyAndSettle({
      isMemfsEnabled: () => false,
      applyPersonality: async () => {
        applied = true;
        return result();
      },
    });

    expect(response.success).toBe(false);
    expect(response.reason).toBe("memfs_disabled");
    expect(response.changed).toBe(false);
    expect(response.applied).toBe(false);
    expect(response.requires_recompile).toBe(false);
    expect(applied).toBe(false);
  });

  test("a dirty worktree is dirty_worktree, and its message stays in error", async () => {
    const message =
      "Memory repo has uncommitted changes. Commit or discard them before switching personality.";
    const response = await applyAndSettle({
      applyPersonality: async () => {
        throw new Error(message);
      },
    });

    expect(response.success).toBe(false);
    expect(response.reason).toBe("dirty_worktree");
    // The raw text is evidence for a human, never the machine-readable reason.
    expect(response.error).toBe(message);
  });

  test("any other throw is apply_failed with the original message in error", async () => {
    const response = await applyAndSettle({
      applyPersonality: async () => {
        throw new Error("git commit exploded");
      },
    });

    expect(response.success).toBe(false);
    expect(response.reason).toBe("apply_failed");
    expect(response.error).toBe("git commit exploded");
  });

  test("a failing memfs probe is apply_failed, not memfs_disabled", async () => {
    // Sending the operator to `/memory memfs enable` for a settings read that
    // threw would be a wrong instruction, so this must not collapse into it.
    const response = await applyAndSettle({
      isMemfsEnabled: () => {
        throw new Error("settings not initialized");
      },
    });

    expect(response.reason).toBe("apply_failed");
    expect(response.error).toBe("settings not initialized");
  });

  test("a non-Error throw is still answered", async () => {
    const response = await applyAndSettle({
      applyPersonality: async () => {
        // A rejected non-Error is legal in JS; the detached task must not reject.
        throw "string failure";
      },
    });

    expect(response.reason).toBe("apply_failed");
    expect(response.error).toBe("string failure");
  });

  test("every failure keeps the three booleans in the shape", async () => {
    // Sequentially, not concurrently: the lock is process-wide, so a parallel
    // batch would answer `busy` for the second and third frames and the
    // assertions below would be measuring the wrong thing.
    const responses = [
      await applyAndSettle({}, { personality: "nope" }),
      await applyAndSettle({ isMemfsEnabled: () => false }),
      await applyAndSettle({
        applyPersonality: async () => {
          throw new Error("boom");
        },
      }),
    ];

    expect(responses.map((response) => response.reason)).toEqual([
      "unknown_personality",
      "memfs_disabled",
      "apply_failed",
    ]);
    for (const response of responses) {
      expect(response.success).toBe(false);
      expect(response.changed).toBe(false);
      expect(response.applied).toBe(false);
      expect(response.requires_recompile).toBe(false);
    }
  });
});

describe("agent_personality_apply serialisation (D-4)", () => {
  test("a second switch while one is in flight answers busy immediately", async () => {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let applied = 0;

    const slow: Parameters<typeof apply>[0] = {
      applyPersonality: async () => {
        applied += 1;
        started.resolve();
        await release.promise;
        return result({ changed: true });
      },
    };

    // First frame: claims the lock inside the synchronous entry.
    expect(apply(slow, { request_id: "first" })).toBe(true);
    await started.promise;

    // Second frame arrives while the first task still holds the lock.
    const claimed = apply(slow, { request_id: "second" });
    expect(claimed).toBe(true);
    // Answered synchronously — no task was scheduled for it.
    expect(sent).toHaveLength(1);
    const busy = sent[0] as AgentPersonalityApplyResponseMessage;
    expect(busy.request_id).toBe("second");
    expect(busy.reason).toBe("busy");
    expect(busy.success).toBe(false);
    expect(busy.error).toContain(AGENT);

    release.resolve();
    await Promise.all(pending.splice(0));

    // Exactly one real apply happened; the loser never reached the repo.
    expect(applied).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.request_id).toBe("first");
    expect(sent[1]?.success).toBe(true);
  });

  test("the lock is released after a failure, so the next switch proceeds", async () => {
    await applyAndSettle({
      applyPersonality: async () => {
        throw new Error("Memory repo has uncommitted changes.");
      },
    });

    const response = await applyAndSettle({
      applyPersonality: async () => result({ changed: true }),
    });
    expect(response.success).toBe(true);
    expect(sent.map((frame) => frame.reason)).toEqual([undefined]);
  });

  test("the lock is released after a busy rejection does not hold it", async () => {
    // A rejection never acquires the lock, so a third frame can still proceed
    // once the original holder finishes.
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const slow: Parameters<typeof apply>[0] = {
      applyPersonality: async () => {
        started.resolve();
        await release.promise;
        return result({ changed: true });
      },
    };

    apply(slow, { request_id: "first" });
    await started.promise;
    apply(slow, { request_id: "second" });
    expect(sent[0]?.reason).toBe("busy");

    release.resolve();
    await Promise.all(pending.splice(0));

    const response = await applyAndSettle({
      applyPersonality: async () => result({ changed: false }),
    });
    expect(response.success).toBe(true);
  });
});

describe("classifyPersonalityApplyError", () => {
  test("matches the dirty-worktree message the applier throws", () => {
    expect(
      classifyPersonalityApplyError(
        new Error(
          "Memory repo has uncommitted changes. Commit or discard them before switching personality.",
        ),
      ).reason,
    ).toBe("dirty_worktree");
  });

  test("is case-insensitive about that message", () => {
    expect(
      classifyPersonalityApplyError(
        new Error("memory repo has uncommitted changes"),
      ).reason,
    ).toBe("dirty_worktree");
  });

  test("maps everything else to apply_failed", () => {
    for (const error of [
      new Error("permission denied"),
      new Error(""),
      "bare string",
      undefined,
    ]) {
      expect(classifyPersonalityApplyError(error).reason).toBe("apply_failed");
    }
  });
});
