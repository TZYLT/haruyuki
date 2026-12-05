import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import type {
  AgentCreateBody,
  Backend,
  ConversationCreateBody,
} from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import type { RecallBuildResult } from "@/backend/local/recall-build";
import {
  buildConversationRecallIndex,
  drain,
  RECALL_FIXTURE_HISTORY_TEXT,
  RECALL_FIXTURE_QUERY,
  recallConversationBody,
  writeRecallMemoryFile,
} from "@/test-utils/recall-fixture";
import type {
  RecallBuildCommand,
  RecallNowCommand,
  RecallNowResponseMessage,
} from "@/types/recall-protocol";
import { parseServerMessage } from "@/websocket/listener/protocol-inbound";
import {
  handleRecallBuildCommand,
  handleRecallNowCommand,
  handleRecallProtocolCommand,
  RECALL_INVALID_QUERY_TEXT,
  RECALL_LOCAL_BACKEND_REQUIRED_TEXT,
} from "./recall";
import type { SafeSocketSend } from "./types";

/**
 * The two passive-recall wires, end to end over a real local store.
 *
 * What this file pins is the seam the TUI does not share: the agent scope the
 * client names, the preformatted-lines-to-structure conversion, the
 * `not_supported` answer for a backend without a local store, the
 * whitespace-query refusal, and the options that cross into the service. The
 * build and search are injected only where the assertion is about *plumbing*
 * (which options crossed the wire, what an exception turns into); everything
 * else runs the real implementation.
 *
 * The fixture here is deliberately git-free (`memfsEnabled: false`): these
 * commands read transcripts and memory files, and the memory repository's
 * hooks are not part of what is under test.
 */

const AGENT = "agent-recall-wire";
const CONVERSATION = "conv-recall-wire";

const runtime = { agent_id: AGENT, conversation_id: CONVERSATION };

type Sent = Array<Record<string, unknown>>;

type WireFixture = {
  storageDir: string;
  backend: LocalBackend;
  agentId: string;
  currentConversationId: string;
};

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function withWireFixture(
  run: (fixture: WireFixture) => Promise<void>,
): Promise<void> {
  const storageDir = await mkdtemp(join(tmpdir(), "hryk-recall-wire-"));
  temporaryDirectories.push(storageDir);
  const backend = new LocalBackend({
    storageDir,
    memfsEnabled: false,
    executionMode: "deterministic",
  });
  const agent = await backend.createAgent({
    name: "Recall Wire",
  } as AgentCreateBody);
  const history = await backend.createConversation({
    agent_id: agent.id,
  } as ConversationCreateBody);
  await drain(
    await backend.createConversationMessageStream(
      history.id,
      recallConversationBody(RECALL_FIXTURE_HISTORY_TEXT, agent.id),
    ),
  );
  // The conversation the probe is scoped to; its own message has to be in the
  // corpus for the `N` filter to be what excludes it.
  const current = await backend.createConversation({
    agent_id: agent.id,
  } as ConversationCreateBody);
  await drain(
    await backend.createConversationMessageStream(
      current.id,
      recallConversationBody(
        `${RECALL_FIXTURE_QUERY} 顺便也说说记账`,
        agent.id,
      ),
    ),
  );
  await buildConversationRecallIndex(storageDir, history.id);
  await buildConversationRecallIndex(storageDir, current.id);
  await writeRecallMemoryFile(
    storageDir,
    agent.id,
    "MEMORY.md",
    "root index\n",
  );
  await writeRecallMemoryFile(
    storageDir,
    agent.id,
    "reference/notes.md",
    "# 记账\n\n财务系统的记账口径在 reference 里，每日对账一次。\n",
  );
  await run({
    storageDir,
    backend,
    agentId: agent.id,
    currentConversationId: current.id,
  });
}

/** A real local backend on an empty temp store, for storage-dir plumbing. */
async function emptyLocalBackend(): Promise<LocalBackend> {
  const storageDir = await mkdtemp(join(tmpdir(), "hryk-recall-wire-store-"));
  temporaryDirectories.push(storageDir);
  return new LocalBackend({
    storageDir,
    memfsEnabled: false,
    executionMode: "deterministic",
  });
}

function buildCommand(
  overrides: Partial<RecallBuildCommand> = {},
): RecallBuildCommand {
  return {
    type: "recall_build",
    request_id: "req-build",
    runtime,
    ...overrides,
  };
}

function nowCommand(
  overrides: Partial<RecallNowCommand> = {},
): RecallNowCommand {
  return {
    type: "recall_now",
    request_id: "req-now",
    runtime,
    query: RECALL_FIXTURE_QUERY,
    ...overrides,
  };
}

function harness(): { sent: Sent; socket: WebSocket; send: SafeSocketSend } {
  const sent: Sent = [];
  const socket = {} as WebSocket;
  const send: SafeSocketSend = (_socket, payload) => {
    sent.push(payload as Record<string, unknown>);
    return true;
  };
  return { sent, socket, send };
}

function lastSent<T = Record<string, unknown>>(sent: Sent): T {
  const payload = sent.at(-1);
  if (payload === undefined) throw new Error("nothing was sent");
  return payload as T;
}

/** A backend that is deliberately not the local one, for the refusal path. */
const nonLocalBackend = {} as unknown as Backend;

describe("recall wire parsing", () => {
  test("the two commands parse as themselves", () => {
    expect(
      parseServerMessage(Buffer.from(JSON.stringify(buildCommand())))?.type,
    ).toBe("recall_build");
    expect(
      parseServerMessage(Buffer.from(JSON.stringify(nowCommand())))?.type,
    ).toBe("recall_now");
  });

  test("a command without an agent scope is not a command", () => {
    expect(
      parseServerMessage(
        Buffer.from(
          JSON.stringify({
            type: "recall_build",
            request_id: "r",
            runtime: { agent_id: "", conversation_id: CONVERSATION },
          }),
        ),
      ),
    ).toBeNull();
  });

  test("a negative or fractional timeout is refused at the guard", () => {
    for (const timeout_ms of [-1, 1.5]) {
      expect(
        parseServerMessage(
          Buffer.from(JSON.stringify(buildCommand({ timeout_ms }))),
        ),
      ).toBeNull();
    }
  });

  test("a whitespace query reaches the handler, which refuses it with a reason", async () => {
    // The guard is shape-only on purpose: "your query is blank" is a user-facing
    // answer, so the frame must not be dropped as an unknown message first.
    expect(
      parseServerMessage(
        Buffer.from(JSON.stringify(nowCommand({ query: "   " }))),
      )?.type,
    ).toBe("recall_now");

    const { sent, socket, send } = harness();
    await handleRecallNowCommand(nowCommand({ query: "   " }), socket, send, {
      resolveBackend: () => nonLocalBackend,
    });
    // The backend refusal comes first; the query check is inside the local path.
    expect(lastSent(sent).error).toBe(RECALL_LOCAL_BACKEND_REQUIRED_TEXT);
  });
});

describe("recall family dispatch", () => {
  test("claims both commands and nothing else", () => {
    const claimed: string[] = [];
    const { socket, send } = harness();
    const context = {
      socket,
      safeSocketSend: send,
      runDetachedListenerTask: (name: string, _task: () => Promise<void>) => {
        claimed.push(name);
      },
    };
    expect(handleRecallProtocolCommand(buildCommand(), context)).toBe(true);
    expect(handleRecallProtocolCommand(nowCommand(), context)).toBe(true);
    expect(
      handleRecallProtocolCommand(
        { type: "recall_settings_get", request_id: "r" },
        context,
      ),
    ).toBe(false);
    expect(claimed).toEqual(["recall_build", "recall_now"]);
  });
});

describe("recall_build", () => {
  test("a backend without a local store answers not_supported, not silence", async () => {
    const { sent, socket, send } = harness();
    await handleRecallBuildCommand(buildCommand(), socket, send, {
      resolveBackend: () => nonLocalBackend,
    });
    const response = lastSent(sent);
    expect(response.success).toBe(false);
    expect(response.summary).toBeNull();
    expect(response.error).toBe(RECALL_LOCAL_BACKEND_REQUIRED_TEXT);
  });

  test("indexes only the agent named in the scope", async () => {
    await withWireFixture(async (fixture) => {
      // A second agent with a conversation of its own: an unscoped build would
      // index it too, and the counts a client reads back would be wrong.
      const other = await fixture.backend.createAgent({
        name: "Other Agent",
      } as AgentCreateBody);
      const otherConversation = await fixture.backend.createConversation({
        agent_id: other.id,
      } as ConversationCreateBody);
      await drain(
        await fixture.backend.createConversationMessageStream(
          otherConversation.id,
          recallConversationBody(
            "a sentence only the other agent can recall",
            other.id,
          ),
        ),
      );

      const { sent, socket, send } = harness();
      await handleRecallBuildCommand(
        buildCommand({
          runtime: {
            agent_id: fixture.agentId,
            conversation_id: fixture.currentConversationId,
          },
        }),
        socket,
        send,
        { resolveBackend: () => fixture.backend },
      );
      const response = lastSent<{
        success: boolean;
        summary: {
          conversations: number;
          indexed: number;
          skipped: number;
          timedOut: boolean;
          failures: unknown[];
        };
      }>(sent);
      expect(response.success).toBe(true);
      expect(response.summary.indexed).toBe(2);
      expect(response.summary.conversations).toBe(2);
      expect(response.summary.failures).toEqual([]);
      expect(response.summary.timedOut).toBe(false);
    });
  });

  test("forwards the agent scope and the budget to the builder", async () => {
    const backend = await emptyLocalBackend();
    const calls: Array<{
      storageDir: string;
      agentId?: string;
      timeoutMs?: number;
    }> = [];
    const built: RecallBuildResult = {
      conversations: 1,
      indexed: 1,
      records: 3,
      skipped: 0,
      failures: [],
      elapsedMs: 12,
      timedOut: true,
    };
    const { sent, socket, send } = harness();
    await handleRecallBuildCommand(
      buildCommand({ timeout_ms: 250 }),
      socket,
      send,
      {
        resolveBackend: () => backend,
        build: async (storageDir, options) => {
          calls.push({
            storageDir,
            ...(options?.agentId === undefined
              ? {}
              : { agentId: options.agentId }),
            ...(options?.timeoutMs === undefined
              ? {}
              : { timeoutMs: options.timeoutMs }),
          });
          return built;
        },
      },
    );
    expect(calls).toEqual([
      {
        storageDir: backend.getLocalStorageDir(),
        agentId: AGENT,
        timeoutMs: 250,
      },
    ]);
    const response = lastSent<{
      success: boolean;
      summary: RecallBuildResult;
    }>(sent);
    expect(response.success).toBe(true);
    expect(response.summary).toEqual(built);
  });

  test("a thrown build is a failed response with the message, not a dropped frame", async () => {
    const backend = await emptyLocalBackend();
    const { sent, socket, send } = harness();
    await handleRecallBuildCommand(buildCommand(), socket, send, {
      resolveBackend: () => backend,
      build: async () => {
        throw new Error("store is unreadable");
      },
    });
    const response = lastSent(sent);
    expect(response.type).toBe("recall_build_response");
    expect(response.success).toBe(false);
    expect(response.summary).toBeNull();
    expect(response.error).toBe("store is unreadable");
  });
});

describe("recall_now", () => {
  test("returns the passages a real turn would inject, with their origin labels", async () => {
    await withWireFixture(async (fixture) => {
      const { sent, socket, send } = harness();
      await handleRecallNowCommand(
        nowCommand({
          runtime: {
            agent_id: fixture.agentId,
            conversation_id: fixture.currentConversationId,
          },
        }),
        socket,
        send,
        { resolveBackend: () => fixture.backend },
      );
      const response = lastSent<RecallNowResponseMessage>(sent);
      expect(response.success).toBe(true);
      expect(response.status).toBe("injected");
      expect(response.timedOut).toBe(false);
      expect(response.passages.length).toBeGreaterThan(0);
      const sources = response.passages.map((passage) => passage.source);
      expect(sources).toContain("transcript");
      expect(sources).toContain("memory");
      const transcript = response.passages.find(
        (passage) => passage.source === "transcript",
      );
      expect(transcript?.header.startsWith("transcript · conversation ")).toBe(
        true,
      );
      expect(transcript?.text.length).toBeGreaterThan(0);
      const memory = response.passages.find(
        (passage) => passage.source === "memory",
      );
      expect(memory?.header.startsWith("memory · ")).toBe(true);
    });
  });

  test("is a dry run: the same probe twice answers the same passages", async () => {
    await withWireFixture(async (fixture) => {
      const run = async (): Promise<RecallNowResponseMessage> => {
        const { sent, socket, send } = harness();
        await handleRecallNowCommand(
          nowCommand({
            runtime: {
              agent_id: fixture.agentId,
              conversation_id: fixture.currentConversationId,
            },
          }),
          socket,
          send,
          { resolveBackend: () => fixture.backend },
        );
        return lastSent<RecallNowResponseMessage>(sent);
      };
      const first = await run();
      const second = await run();
      expect(first.passages).toEqual(second.passages);
      // The dedup window the turn path writes is untouched: a probe is not a turn.
      expect(second.status).toBe("injected");
    });
  });

  test("forwards the query, the conversation scope and the timeout override", async () => {
    const backend = await emptyLocalBackend();
    const calls: Array<Record<string, unknown>> = [];
    const { sent, socket, send } = harness();
    await handleRecallNowCommand(
      nowCommand({ query: "  ledger  ", timeout_ms: 0 }),
      socket,
      send,
      {
        resolveBackend: () => backend,
        run: async (request) => {
          calls.push({
            agentId: request.agentId,
            conversationId: request.conversationId,
            userText: request.userText,
            dryRun: request.dryRun,
            currentTurn: request.currentTurn,
            timeoutMs: request.options?.timeoutMs,
            dedupTurns: request.options?.dedupTurns,
          });
          return {
            entries: [],
            status: "no-match",
            diagnostics: { threshold: 0, candidates: 0, sources: [] },
            timedOut: true,
            reason: "deadline",
          };
        },
      },
    );
    expect(calls).toEqual([
      {
        agentId: AGENT,
        conversationId: CONVERSATION,
        userText: "ledger",
        dryRun: true,
        currentTurn: 0,
        timeoutMs: 0,
        dedupTurns: 0,
      },
    ]);
    const response = lastSent<RecallNowResponseMessage>(sent);
    expect(response.success).toBe(true);
    expect(response.status).toBe("no-match");
    expect(response.passages).toEqual([]);
    expect(response.timedOut).toBe(true);
    expect(response.reason).toBe("deadline");
  });

  test("a blank query is refused before the store is touched", async () => {
    const backend = await emptyLocalBackend();
    const { sent, socket, send } = harness();
    await handleRecallNowCommand(nowCommand({ query: "  " }), socket, send, {
      resolveBackend: () => backend,
      run: async () => {
        throw new Error("the search must not run");
      },
    });
    const response = lastSent<RecallNowResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.status).toBeNull();
    expect(response.error).toBe(RECALL_INVALID_QUERY_TEXT);
  });

  test("a thrown search is a failed response with the message", async () => {
    const backend = await emptyLocalBackend();
    const { sent, socket, send } = harness();
    await handleRecallNowCommand(nowCommand(), socket, send, {
      resolveBackend: () => backend,
      run: async () => {
        throw new Error("index unreadable");
      },
    });
    const response = lastSent<RecallNowResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.passages).toEqual([]);
    expect(response.error).toBe("index unreadable");
  });
});
