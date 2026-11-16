/**
 * P-02 context_pending (M1, B-04a): the prefix-freeze pending report over the
 * app-server protocol.
 *
 * The handler reads a real local backend over a temp storage dir, so these tests
 * cover the wiring end to end:
 *
 * - the wire is an explicit snake_case projection - no camelCase key survives;
 * - full:false carries no diff, full:true does, and an oversized diff is cut at
 *   256 KiB with full_diff_truncated set;
 * - an unknown conversation answers not_found and CREATES NOTHING: the
 *   conversations/ directory count is unchanged and the report is never read;
 * - a missing report and an unreadable memory repo never render as "clean";
 * - a backend without the prefix freeze answers not_supported.
 *
 * The memory repositories here are pre-seeded with core.hooksPath pointed at an
 * empty directory. That is a test-environment constraint, not a product
 * convenience: this checkout's MSYS env cannot execute the harness's own memory
 * pre-commit hook (the same Permission denied that breaks
 * local-backend-freeze.test.ts on this machine), and a fixture that committed
 * through it would fail for a reason unrelated to the wire.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type WebSocket from "ws";
import { __testSetBackend, type Backend } from "@/backend";
import type { HeadlessTurnExecutor } from "@/backend/dev/headless-turn-executor";
import { LocalBackend } from "@/backend/local/local-backend";
import type { ContextPendingReport } from "@/backend/local/prefix-freeze";
import {
  CONTEXT_PENDING_FULL_DIFF_MAX_BYTES,
  CONTEXT_PENDING_TRUNCATION_MARKER,
  type ContextPendingWire,
} from "@/types/context-pending-protocol";
import {
  CONTEXT_PENDING_CONVERSATION_LOOKUP_LIMIT,
  CONTEXT_PENDING_CONVERSATION_UNVERIFIED_TEXT,
  CONTEXT_PENDING_LOCAL_BACKEND_REQUIRED_TEXT,
  CONTEXT_PENDING_SCOPE_NOT_FOUND_TEXT,
  contextPendingNotFoundText,
  handleContextPendingProtocolCommand,
  toContextPendingWire,
} from "@/websocket/listener/commands/context-pending";
import type {
  RunDetachedListenerTask,
  SafeSocketSend,
} from "@/websocket/listener/commands/types";
import { isContextPendingCommand } from "@/websocket/listener/context-pending-protocol-inbound";

const temporaryDirectories: string[] = [];
const originalHaruyukiHome = process.env.HARUYUKI_HOME;

const okExecutor: HeadlessTurnExecutor = {
  async execute() {
    const chunks: LettaStreamingResponse[] = [
      {
        message_type: "assistant_message",
        content: [{ type: "text", text: "ok" }],
      } as LettaStreamingResponse,
      {
        message_type: "stop_reason",
        stop_reason: "end_turn",
      } as LettaStreamingResponse,
    ];
    return {
      controller: new AbortController(),
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      },
    } as never;
  },
};

afterEach(async () => {
  __testSetBackend(null);
  if (originalHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = originalHaruyukiHome;
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function createStorageDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "listener-context-pending-"));
  temporaryDirectories.push(directory);
  return directory;
}

/** A memory repository the fixture owns: harness hooks bypassed, one commit. */
function seedMemoryRepo(memoryDir: string, storageDir: string): void {
  const emptyHooks = join(storageDir, "test-empty-hooks");
  mkdirSync(memoryDir, { recursive: true });
  mkdirSync(emptyHooks, { recursive: true });
  git(memoryDir, ["init", "-q", "-b", "main"]);
  git(memoryDir, ["config", "user.name", "Letta Test"]);
  git(memoryDir, ["config", "user.email", "test@example.test"]);
  git(memoryDir, ["config", "commit.gpgsign", "false"]);
  git(memoryDir, ["config", "core.hooksPath", emptyHooks]);
  writeFileSync(
    join(memoryDir, "notes.md"),
    '---\ndescription: "seed"\n---\nseed body\n',
    "utf8",
  );
  git(memoryDir, ["add", "notes.md"]);
  git(memoryDir, ["commit", "-m", "seed memory"]);
}

/** Commit a memory write so the conversation's applied revision falls behind. */
function commitMemory(
  memoryDir: string,
  fileName: string,
  contents: string,
): void {
  writeFileSync(join(memoryDir, fileName), contents, "utf8");
  git(memoryDir, ["add", fileName]);
  git(memoryDir, ["commit", "-m", `test change ${fileName}`]);
}

interface Fixture {
  backend: LocalBackend;
  storageDir: string;
  memoryDir: string;
  conversationId: string;
  agentId: string;
}

/**
 * Mint the agent on a memfs-disabled backend (no repository write), seed its
 * memory repository, then open the reporting backend on the same storage dir
 * with that repository as its memory dir.
 */
async function fixture(): Promise<Fixture> {
  const storageDir = await createStorageDirectory();
  process.env.HARUYUKI_HOME = storageDir;
  const minter = new LocalBackend({
    storageDir,
    executor: okExecutor,
    memfsEnabled: false,
  });
  const agent = await minter.createAgent({ name: "Context Pending" } as never);
  const memoryDir = join(storageDir, "memfs", agent.id, "memory");
  seedMemoryRepo(memoryDir, storageDir);

  const backend = new LocalBackend({
    storageDir,
    memoryDir,
    executor: okExecutor,
    memfsEnabled: true,
  });
  __testSetBackend(backend);
  const conversation = await backend.createConversation({
    agent_id: agent.id,
  } as never);
  return {
    backend,
    storageDir,
    memoryDir,
    conversationId: conversation.id,
    agentId: agent.id,
  };
}

interface ProtocolHarness {
  sent: Record<string, unknown>[];
  tasks: Promise<void>[];
  context: {
    socket: WebSocket;
    safeSocketSend: SafeSocketSend;
    runDetachedListenerTask: RunDetachedListenerTask;
  };
}

function protocolHarness(): ProtocolHarness {
  const sent: Record<string, unknown>[] = [];
  const tasks: Promise<void>[] = [];
  return {
    sent,
    tasks,
    context: {
      socket: {} as WebSocket,
      safeSocketSend: (_socket, payload) => {
        sent.push(payload as Record<string, unknown>);
        return true;
      },
      runDetachedListenerTask: (_name, task) => {
        tasks.push(task());
      },
    },
  };
}

async function sendCommand(
  command: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const harness = protocolHarness();
  expect(handleContextPendingProtocolCommand(command, harness.context)).toBe(
    true,
  );
  await Promise.all(harness.tasks);
  const response = harness.sent.at(-1);
  if (!response) throw new Error("no context_pending response was sent");
  return response;
}

function pendingCommand(
  f: Fixture,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "context_pending",
    request_id: "pending-1",
    conversation_id: f.conversationId,
    agent_id: f.agentId,
    ...extra,
  };
}

function reportOf(response: Record<string, unknown>): ContextPendingWire {
  const report = response.report;
  if (!report || typeof report !== "object") {
    throw new Error("the response carried no report");
  }
  return report as ContextPendingWire;
}

async function conversationDirectoryCount(storageDir: string): Promise<number> {
  return (await readdir(join(storageDir, "conversations"))).length;
}

describe("context_pending over the wire", () => {
  // Per-test, not beforeAll: `afterEach` removes every temp directory it
  // tracked, so a shared fixture would be deleted underneath the next test.
  let f: Fixture;

  beforeEach(async () => {
    f = await fixture();
  }, 120000);

  test("the report is a snake_case projection, never the camelCase report", async () => {
    commitMemory(
      f.memoryDir,
      "notes.md",
      '---\ndescription: "mixed"\n---\nchanged\n',
    );

    const response = await sendCommand(pendingCommand(f));

    expect(response.type).toBe("context_pending_response");
    expect(response.request_id).toBe("pending-1");
    expect(response.success).toBe(true);
    const report = reportOf(response);

    // Exactly nine top-level fields, all snake_case.
    expect(Object.keys(report).sort()).toEqual([
      "dirty",
      "has_pending",
      "has_snapshot",
      "memory",
      "model",
      "model_settings_changed",
      "skills_changed",
      "system_changed",
      "tools",
    ]);
    // The in-process report's own field names never reach the wire.
    expect(JSON.stringify(response)).not.toMatch(
      /"(hasSnapshot|systemChanged|skillsChanged|modelSettingsChanged|hasPending|unappliedCommits|diffStat|fullDiff|appliedRevision|committedRevision|fullDiffTruncated)"/,
    );

    expect(report.has_snapshot).toBe(true);
    expect(report.memory.unapplied_commits.length).toBeGreaterThan(0);
    expect(report.memory.diff_stat.length).toBeGreaterThan(0);
    expect(report.memory.reachable).toBe(true);
    expect(report.has_pending).toBe(true);
    expect(report.model.changed).toBe(false);
  }, 120000);

  test("full:false carries no diff and full:true does; a short diff is not flagged", async () => {
    commitMemory(
      f.memoryDir,
      "short.md",
      '---\ndescription: "short"\n---\nA SHORT MARKER LINE\n',
    );

    const withoutFull = reportOf(
      await sendCommand(pendingCommand(f, { full: false })),
    );
    expect(withoutFull.memory.full_diff).toBeUndefined();
    expect(withoutFull.memory.full_diff_truncated).toBeUndefined();

    const withFull = reportOf(
      await sendCommand(pendingCommand(f, { full: true })),
    );
    expect(typeof withFull.memory.full_diff).toBe("string");
    expect(withFull.memory.full_diff).toContain("A SHORT MARKER LINE");
    expect(withFull.memory.full_diff_truncated).toBeUndefined();
    expect(withFull.memory.full_diff_bytes).toBeUndefined();
  }, 120000);

  test("an oversized full diff is cut at 256 KiB and flagged as truncated", async () => {
    commitMemory(
      f.memoryDir,
      "big.md",
      `---\ndescription: "big"\n---\n${"x".repeat(300 * 1024)}\n`,
    );

    const report = reportOf(
      await sendCommand(pendingCommand(f, { full: true })),
    );
    const fullDiff = report.memory.full_diff ?? "";

    expect(report.memory.full_diff_truncated).toBe(true);
    expect(report.memory.full_diff_bytes).toBeGreaterThan(
      CONTEXT_PENDING_FULL_DIFF_MAX_BYTES,
    );
    expect(Buffer.byteLength(fullDiff, "utf8")).toBeLessThanOrEqual(
      CONTEXT_PENDING_FULL_DIFF_MAX_BYTES,
    );
    expect(fullDiff.endsWith(CONTEXT_PENDING_TRUNCATION_MARKER)).toBe(true);
    // The stat summary is always whole: only the diff is capped.
    expect(report.memory.diff_stat).not.toContain(
      CONTEXT_PENDING_TRUNCATION_MARKER,
    );
  }, 120000);
});

describe("the existence gate", () => {
  let f: Fixture;

  beforeEach(async () => {
    f = await fixture();
  }, 120000);

  test("an unknown conversation answers not_found without creating anything", async () => {
    const before = await conversationDirectoryCount(f.storageDir);
    const reads: string[] = [];
    class RecordingBackend extends LocalBackend {
      override async getContextPending(
        conversationId: string,
        agentId: string,
        options: { full?: boolean } = {},
      ): Promise<ContextPendingReport> {
        reads.push(conversationId);
        return super.getContextPending(conversationId, agentId, options);
      }
    }
    __testSetBackend(
      new RecordingBackend({
        storageDir: f.storageDir,
        memoryDir: f.memoryDir,
        executor: okExecutor,
        memfsEnabled: true,
      }),
    );

    const unknownConversationId = "local-conv-never-created";
    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-unknown",
      conversation_id: unknownConversationId,
      agent_id: f.agentId,
    });

    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(response.error).toBe(
      contextPendingNotFoundText(unknownConversationId),
    );
    // The report was never read, so the backend's creating retrieve could
    // not run either.
    expect(reads).toEqual([]);
    expect(await conversationDirectoryCount(f.storageDir)).toBe(before);
  }, 120000);

  test("the implicit default conversation is readable without a listing", async () => {
    const reads: string[] = [];
    class RecordingBackend extends LocalBackend {
      override async getContextPending(
        conversationId: string,
        agentId: string,
        options: { full?: boolean } = {},
      ): Promise<ContextPendingReport> {
        reads.push(conversationId);
        return super.getContextPending(conversationId, agentId, options);
      }
    }
    __testSetBackend(
      new RecordingBackend({
        storageDir: f.storageDir,
        memoryDir: f.memoryDir,
        executor: okExecutor,
        memfsEnabled: true,
      }),
    );

    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-default",
      conversation_id: "default",
      agent_id: f.agentId,
    });

    // default is the implicit conversation the local backend never lists;
    // the gate admits it and the read proceeds.
    expect(response.success).toBe(true);
    expect(reads).toEqual(["default"]);
    expect(typeof reportOf(response).has_snapshot).toBe("boolean");
  }, 120000);

  test("the default id with an agent the store does not hold is refused", async () => {
    const before = await conversationDirectoryCount(f.storageDir);
    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-default-ghost",
      conversation_id: "default",
      agent_id: "agent-that-does-not-exist",
    });

    // A stable `not_found` fact, not the store's free-form wording — and the
    // read never reaches a creating retrieve (the directory count proves it).
    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(response.error).toBe(CONTEXT_PENDING_SCOPE_NOT_FOUND_TEXT);
    expect(await conversationDirectoryCount(f.storageDir)).toBe(before);
  }, 120000);
});

describe("the failure shapes", () => {
  test("an unreadable memory repo is reported as unknown, not as clean", async () => {
    const f = await fixture();
    commitMemory(
      f.memoryDir,
      "notes.md",
      '---\ndescription: "broken"\n---\nchanged\n',
    );
    await rm(join(f.memoryDir, ".git"), { recursive: true, force: true });

    const response = await sendCommand(pendingCommand(f));
    expect(response.success).toBe(true);
    const report = reportOf(response);
    expect(report.memory.reachable).toBe(false);
    expect(report.memory.unapplied_commits).toEqual([]);
    expect(report.memory.diff_stat).toBe("");
  }, 120000);

  test("a backend without a report is success:false, never a clean report", async () => {
    const f = await fixture();
    class NoReportBackend extends LocalBackend {
      override async getContextPending(): Promise<ContextPendingReport> {
        return undefined as never;
      }
    }
    __testSetBackend(
      new NoReportBackend({
        storageDir: f.storageDir,
        memoryDir: f.memoryDir,
        executor: okExecutor,
        memfsEnabled: true,
      }),
    );

    const response = await sendCommand(pendingCommand(f));
    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(String(response.error)).toContain("no report");
  }, 120000);

  test("a non-local backend answers not_supported", async () => {
    __testSetBackend({} as Backend);
    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-unsupported",
      conversation_id: "conv-1",
      agent_id: "agent-1",
    });
    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(response.error).toBe(CONTEXT_PENDING_LOCAL_BACKEND_REQUIRED_TEXT);
  });

  test("the gate's page is large enough that a real store resolves in one scan", async () => {
    const target = "local-conv-1";
    const rows = [
      ...Array.from({ length: 29 }, (_, index) => ({
        id: `local-conv-${index + 2}`,
      })),
      { id: target },
    ];
    let read = false;
    __testSetBackend({
      // Newest-first the way the local list answers, honoring the page limit.
      listConversations: async (body: { limit?: number }) =>
        rows.slice(0, body.limit ?? 20),
      getContextPending: async () => {
        read = true;
        return baseReport();
      },
    } as never);

    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-dense-page",
      conversation_id: target,
      agent_id: "agent-1",
    });

    // A 20-row page would push this existing id behind the page and call it
    // not_found; the gate's page must include it.
    expect(response.success).toBe(true);
    expect(read).toBe(true);
  });

  test("a conversation owned by another agent is refused, not mixed", async () => {
    __testSetBackend({
      listConversations: async () => [
        { id: "local-conv-9", agent_id: "owner-agent" },
      ],
      getContextPending: async () => {
        throw new Error("another agent's memory must not be read");
      },
    } as never);

    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-foreign-owner",
      conversation_id: "local-conv-9",
      agent_id: "other-agent",
    });

    // The report pairs the conversation's snapshot with the named agent's
    // memory repository; two different owners would mix two agents' state.
    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(response.error).toBe(CONTEXT_PENDING_SCOPE_NOT_FOUND_TEXT);
  });

  test("an ownerless (agent-free) row is read through its execution agent", async () => {
    let read = false;
    __testSetBackend({
      listConversations: async () => [
        {
          id: "local-conv-9",
          agent_id: null,
          execution_agent_id: "execution-agent",
        },
      ],
      getContextPending: async () => {
        read = true;
        return baseReport();
      },
    } as never);

    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-agent-free",
      conversation_id: "local-conv-9",
      agent_id: "execution-agent",
    });

    expect(response.success).toBe(true);
    expect(read).toBe(true);
  });

  test("an agent-free row refuses a different agent than its execution agent", async () => {
    __testSetBackend({
      listConversations: async () => [
        {
          id: "local-conv-9",
          agent_id: null,
          execution_agent_id: "execution-agent",
        },
      ],
      getContextPending: async () => {
        throw new Error("another agent's memory must not be read");
      },
    } as never);

    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-agent-free-foreign",
      conversation_id: "local-conv-9",
      agent_id: "other-agent",
    });

    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(response.error).toBe(CONTEXT_PENDING_SCOPE_NOT_FOUND_TEXT);
  });

  test("an agent-free row with no execution agent stays readable", async () => {
    let read = false;
    __testSetBackend({
      listConversations: async () => [{ id: "local-conv-9", agent_id: null }],
      getContextPending: async () => {
        read = true;
        return baseReport();
      },
    } as never);

    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-agent-free-legacy",
      conversation_id: "local-conv-9",
      agent_id: "execution-agent",
    });

    expect(response.success).toBe(true);
    expect(read).toBe(true);
  });

  test("a full lookup page without the exact id is unverified, not missing", async () => {
    __testSetBackend({
      listConversations: async () =>
        Array.from(
          { length: CONTEXT_PENDING_CONVERSATION_LOOKUP_LIMIT },
          (_, index) => ({ id: `filler-${index}` }),
        ),
      getContextPending: async () => {
        throw new Error("the gate must not read an unverified conversation");
      },
    } as never);

    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-full-page",
      conversation_id: "local-conv-1",
      agent_id: "agent-1",
    });

    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(response.error).toBe(CONTEXT_PENDING_CONVERSATION_UNVERIFIED_TEXT);
    expect(response.error).not.toBe(contextPendingNotFoundText("local-conv-1"));
  });

  test("a failed existence listing is unverified, not missing", async () => {
    __testSetBackend({
      listConversations: async () => {
        throw new Error("backend offline");
      },
      getContextPending: async () => {
        throw new Error("the gate must not read");
      },
    } as never);

    const response = await sendCommand({
      type: "context_pending",
      request_id: "pending-listing-failed",
      conversation_id: "local-conv-1",
      agent_id: "agent-1",
    });

    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(response.error).toBe(CONTEXT_PENDING_CONVERSATION_UNVERIFIED_TEXT);
  });
});

describe("the guard and the projection", () => {
  test("the inbound guard accepts a well-formed command and rejects the rest", () => {
    const valid = {
      type: "context_pending",
      request_id: "r1",
      conversation_id: "c1",
      agent_id: "a1",
      full: true,
    };
    expect(isContextPendingCommand(valid)).toBe(true);
    expect(isContextPendingCommand({ ...valid, full: undefined })).toBe(true);
    // Required agent_id: the report belongs to one agent's memory repo.
    expect(
      isContextPendingCommand({
        type: "context_pending",
        request_id: "r1",
        conversation_id: "c1",
      }),
    ).toBe(false);
    expect(isContextPendingCommand({ ...valid, full: "yes" })).toBe(false);
    expect(isContextPendingCommand({ ...valid, request_id: "" })).toBe(false);
    expect(isContextPendingCommand({ ...valid, conversation_id: "" })).toBe(
      false,
    );
    expect(isContextPendingCommand({ type: "usage_aggregate" })).toBe(false);
    expect(isContextPendingCommand(null)).toBe(false);
    expect(isContextPendingCommand([])).toBe(false);
  });

  test("the handler ignores commands outside the family", () => {
    const harness = protocolHarness();
    expect(
      handleContextPendingProtocolCommand(
        { type: "cron_list", request_id: "r1" },
        harness.context,
      ),
    ).toBe(false);
    expect(harness.tasks).toHaveLength(0);
  });

  test("the projection cuts on a byte boundary without splitting a character", () => {
    const report = baseReport({
      memory: {
        unappliedCommits: ["abc123 note"],
        diffStat: "1 file changed",
        // 3 bytes per character: 40 characters = 120 bytes.
        fullDiff: "\u8bed".repeat(40),
        reachable: true,
      },
    });
    const wire = toContextPendingWire(report, 120);
    const diff = wire.memory.full_diff ?? "";

    expect(wire.memory.full_diff_truncated).toBe(true);
    expect(wire.memory.full_diff_bytes).toBe(120);
    expect(Buffer.byteLength(diff, "utf8")).toBeLessThanOrEqual(120);
    expect(diff.endsWith(CONTEXT_PENDING_TRUNCATION_MARKER)).toBe(true);
    expect(diff).toContain("\u8bed");
    // No replacement character: the cut never split a 3-byte sequence.
    expect(diff).not.toContain("\ufffd");
  });

  test("a surrogate pair straddling the cap is never split", () => {
    // 2 ASCII bytes + 10 four-byte emoji. A cap of 42 bytes minus the marker
    // lands mid-pair if the cut counts UTF-16 units instead of UTF-8 bytes.
    const source = `xy${"😀".repeat(10)}`;
    const wire = toContextPendingWire(
      baseReport({
        memory: {
          unappliedCommits: [],
          diffStat: "1 file changed",
          fullDiff: source,
          reachable: true,
        },
      }),
      42,
    );
    const diff = wire.memory.full_diff ?? "";

    expect(wire.memory.full_diff_bytes).toBe(Buffer.byteLength(source, "utf8"));
    expect(wire.memory.full_diff_truncated).toBe(true);
    expect(Buffer.byteLength(diff, "utf8")).toBeLessThanOrEqual(42);
    // A split pair would surface as U+FFFD; the prefix must be real text.
    expect(diff).not.toContain("\uFFFD");
    const body = diff.slice(0, -CONTEXT_PENDING_TRUNCATION_MARKER.length);
    expect(body).toBe("xy😀😀😀😀");
    expect(source.startsWith(body)).toBe(true);
  });

  test("an under-cap diff is emitted verbatim with no truncation fields", () => {
    const wire = toContextPendingWire(
      baseReport({
        memory: {
          unappliedCommits: [],
          diffStat: "1 file changed",
          fullDiff: "short diff body",
          reachable: true,
        },
      }),
    );
    expect(wire.memory.full_diff).toBe("short diff body");
    expect(wire.memory.full_diff_truncated).toBeUndefined();
    expect(wire.memory.full_diff_bytes).toBeUndefined();
  });
});

function baseReport(
  overrides: Partial<ContextPendingReport> = {},
): ContextPendingReport {
  return {
    hasSnapshot: true,
    memory: {
      unappliedCommits: [],
      diffStat: "",
      reachable: true,
    },
    systemChanged: false,
    skillsChanged: false,
    tools: { added: [], removed: [], changed: false },
    model: { applied: "openai/a", live: "openai/b", changed: true },
    modelSettingsChanged: false,
    dirty: false,
    hasPending: true,
    ...overrides,
  };
}
