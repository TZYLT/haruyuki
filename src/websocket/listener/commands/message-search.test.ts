/**
 * P-10 `message_search` handler coverage.
 *
 * Three things are worth a test here, and they are the three the wire actually
 * adds to the existing search:
 *
 * 1. **The scope guard.** The existing scan walks every conversation directory
 *    when it is handed no `agent_id`, so a request that reaches it unscoped
 *    searches every agent on the machine. The refusal that prevents this is the
 *    only line of defence, and its three cases (agent given / `all_agents` /
 *    neither) are each asserted against a **real** local store holding two
 *    agents' transcripts — a recording stub could not prove the scan stays
 *    inside one agent.
 * 2. **The `fts` default.** Against the same real store, so the default is
 *    proven to be the mode the backend actually accepts rather than merely a
 *    constant.
 * 3. **`limit` reaches the backend.** Recorded on the body, because the field is
 *    omitted from the body when the client omits it (the backend owns the
 *    default).
 *
 * Every temp path is created here: `HARUYUKI_HOME` and
 * `LETTA_LOCAL_BACKEND_DIR` both point into the temp directory, and the local
 * backend is constructed over it explicitly, so nothing in this file can read or
 * write the real `~/.haruyuki`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import {
  LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT,
  LOCAL_TRANSCRIPT_LEGACY_SCHEMA_VERSION,
  LOCAL_TRANSCRIPT_PROVIDER_STACK,
} from "@/backend/local/local-transcript";
import type { LocalTranscriptSearchBody } from "@/backend/local/transcript-search";
import { searchMessagesForBackend } from "@/backend/message-search";
import type {
  MessageSearchCommand,
  MessageSearchResponseMessage,
  MessageSearchResults,
} from "@/types/message-search-protocol";
import {
  handleMessageSearchCommand,
  handleMessageSearchRequest,
  MESSAGE_SEARCH_SCOPE_REQUIRED_TEXT,
  type MessageSearchRunner,
  resolveMessageSearchScope,
} from "@/websocket/listener/commands/message-search";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

const AGENT_A = "agent-alpha";
const AGENT_B = "agent-beta";

const previousHome = process.env.HOME;
const previousHaruyukiHome = process.env.HARUYUKI_HOME;
const previousLocalBackendDir = process.env.LETTA_LOCAL_BACKEND_DIR;

let testHome: string;
let storageDir: string;
let backend: LocalBackend;
let sent: unknown[];
let socket: WebSocket;
let send: SafeSocketSend;

/** A legacy-format transcript: one conversation directory per agent. */
async function writeTranscript(input: {
  directory: string;
  conversationId: string;
  agentId: string;
  texts: readonly string[];
}): Promise<void> {
  const conversationDir = join(storageDir, "conversations", input.directory);
  await mkdir(conversationDir, { recursive: true });
  await writeFile(
    join(conversationDir, "conversation.json"),
    `${JSON.stringify({
      id: input.conversationId,
      agent_id: input.agentId,
      in_context_message_ids: [],
    })}\n`,
  );
  await writeFile(
    join(conversationDir, "manifest.json"),
    `${JSON.stringify({
      schema_version: LOCAL_TRANSCRIPT_LEGACY_SCHEMA_VERSION,
      message_format: LOCAL_TRANSCRIPT_LEGACY_MESSAGE_FORMAT,
      provider_stack: LOCAL_TRANSCRIPT_PROVIDER_STACK,
      created_at: "2026-01-01T00:00:00.000Z",
    })}\n`,
  );
  await writeFile(
    join(conversationDir, "messages.jsonl"),
    `${input.texts
      .map((text, index) =>
        JSON.stringify({
          id: `${input.directory}-${index}`,
          role: "user",
          content: [{ type: "text", text }],
          timestamp: 1_700_000_000_000 + index,
        }),
      )
      .join("\n")}\n`,
  );
}

function command(
  overrides: Partial<MessageSearchCommand> = {},
): MessageSearchCommand {
  return {
    type: "message_search",
    request_id: "search-1",
    runtime: { agent_id: AGENT_A, conversation_id: "conv-alpha" },
    query: "orchid",
    ...overrides,
  };
}

/** The production runner, but against this test's storage directory. */
const realRunner: MessageSearchRunner = (body) =>
  searchMessagesForBackend(body, backend);

async function run(
  overrides: Partial<MessageSearchCommand> = {},
  search: MessageSearchRunner = realRunner,
): Promise<MessageSearchResponseMessage> {
  sent = [];
  await handleMessageSearchRequest(command(overrides), socket, send, search);
  return sent.at(-1) as MessageSearchResponseMessage;
}

/** A runner that answers with a fixed body and records what it was handed. */
function recordingRunner(results: MessageSearchResults = []): {
  runner: MessageSearchRunner;
  bodies: LocalTranscriptSearchBody[];
} {
  const bodies: LocalTranscriptSearchBody[] = [];
  return {
    bodies,
    runner: async (body) => {
      bodies.push(body);
      return results;
    },
  };
}

beforeEach(async () => {
  testHome = await mkdtemp(join(tmpdir(), "hryk-message-search-"));
  storageDir = join(testHome, "lc-local-backend");
  // Both roots that resolve through `HARUYUKI_HOME` are redirected, and the
  // local backend is also constructed explicitly over the temp storage dir, so
  // the real harness root is unreachable from this file even by accident.
  process.env.HARUYUKI_HOME = testHome;
  process.env.HOME = testHome;
  process.env.LETTA_LOCAL_BACKEND_DIR = storageDir;
  backend = new LocalBackend({
    storageDir,
    executionMode: "deterministic",
  });
  // Installed process-wide so the *dispatch* test reaches it too: the production
  // entry point calls `searchMessagesForBackend` with no backend argument, and
  // that resolves `getBackend()`. Without this the dispatch test would silently
  // depend on the env var above being read first.
  __testSetBackend(backend);
  await writeTranscript({
    directory: "alpha",
    conversationId: "conv-alpha",
    agentId: AGENT_A,
    texts: ["an orchid appears in alpha's transcript"],
  });
  await writeTranscript({
    directory: "beta",
    conversationId: "conv-beta",
    agentId: AGENT_B,
    texts: ["an orchid appears in beta's transcript"],
  });
  sent = [];
  socket = {} as WebSocket;
  send = (_socket, payload) => {
    sent.push(payload);
    return true;
  };
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  if (previousLocalBackendDir === undefined)
    delete process.env.LETTA_LOCAL_BACKEND_DIR;
  else process.env.LETTA_LOCAL_BACKEND_DIR = previousLocalBackendDir;
  // Restored *after* the env, not before: `__testSetBackend(null)` builds a
  // fresh backend from the ambient env, so doing it first would point a later
  // file's `getBackend()` at the temp store this hook is about to delete.
  __testSetBackend(null);
  await rm(testHome, { recursive: true, force: true });
});

describe("message_search scope guard", () => {
  test("an agent in the runtime scopes the scan to that agent", async () => {
    const response = await run();

    expect(response.success).toBe(true);
    expect(response.request_id).toBe("search-1");
    const conversationIds = response.results.map(
      (result) => (result as { conversation_id?: string }).conversation_id,
    );
    expect(conversationIds).toEqual(["conv-alpha"]);
    // The other agent's matching message exists and is *not* returned: this is
    // the whole point of the guard, asserted against the real scan.
    expect(JSON.stringify(response)).not.toContain("beta");
  });

  test("all_agents searches every agent, and wins over a given runtime agent", async () => {
    const response = await run({ all_agents: true });

    expect(response.success).toBe(true);
    const conversationIds = response.results
      .map((result) => (result as { conversation_id?: string }).conversation_id)
      .sort();
    expect(conversationIds).toEqual(["conv-alpha", "conv-beta"]);
  });

  test("all_agents alone works without an agent in the runtime", async () => {
    const response = await run({
      runtime: { conversation_id: "conv-alpha" },
      all_agents: true,
    });

    expect(response.success).toBe(true);
    expect(response.results.length).toBe(2);
  });

  test("neither an agent nor all_agents is refused, not silently widened", async () => {
    const response = await run({ runtime: {} });

    expect(response.success).toBe(false);
    expect(response.error).toBe(MESSAGE_SEARCH_SCOPE_REQUIRED_TEXT);
    expect(response.results).toEqual([]);
    // A full-store scan would have returned both agents' messages; the refusal
    // must not have run the search at all.
    expect(JSON.stringify(response)).not.toContain("orchid");
  });

  test("a null agent id is treated as absent", async () => {
    const response = await run({ runtime: { agent_id: null } });

    expect(response.success).toBe(false);
    expect(response.error).toBe(MESSAGE_SEARCH_SCOPE_REQUIRED_TEXT);
  });

  test("a blank agent id is refused rather than answered as an empty result", async () => {
    // A blank id would compare unequal to every conversation's agent and come
    // back as `[]` — a silent wrong answer instead of a refusal.
    const response = await run({ runtime: { agent_id: "   " } });

    expect(response.success).toBe(false);
    expect(response.error).toBe(MESSAGE_SEARCH_SCOPE_REQUIRED_TEXT);
  });
});

describe("resolveMessageSearchScope", () => {
  test("reports the three cases", () => {
    expect(
      resolveMessageSearchScope({ runtime: { agent_id: AGENT_A } }),
    ).toEqual({ ok: true, agentId: AGENT_A, allAgents: false });
    expect(
      resolveMessageSearchScope({ runtime: {}, all_agents: true }),
    ).toEqual({ ok: true, agentId: undefined, allAgents: true });
    expect(resolveMessageSearchScope({ runtime: {} })).toEqual({ ok: false });
  });
});

describe("message_search mode", () => {
  test("omitting search_mode runs fts, which the local backend accepts", async () => {
    const response = await run();

    expect(response.success).toBe(true);
    expect(response.results.length).toBeGreaterThan(0);
  });

  test("an explicit fts request answers the same results as the default", async () => {
    const byDefault = await run();
    const explicit = await run({ search_mode: "fts" });

    expect(explicit.results).toEqual(byDefault.results);
  });

  test("hybrid is refused by the backend, and the refusal is reported", async () => {
    const response = await run({ search_mode: "hybrid" });

    expect(response.success).toBe(false);
    // The backend's own text, not a re-worded copy: it names the mode and the
    // supported one.
    expect(response.error).toContain('"hybrid"');
    expect(response.error).toContain('Use "fts"');
    expect(response.results).toEqual([]);
  });

  test("vector is refused the same way", async () => {
    const response = await run({ search_mode: "vector" });

    expect(response.success).toBe(false);
    expect(response.error).toContain('"vector"');
  });
});

describe("message_search body", () => {
  test("limit is passed through to the backend", async () => {
    const { runner, bodies } = recordingRunner();
    const response = await run({ limit: 3 }, runner);

    expect(response.success).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.limit).toBe(3);
  });

  test("an omitted limit is omitted, not defaulted on the wire", async () => {
    const { runner, bodies } = recordingRunner();

    await run({}, runner);

    expect(bodies[0]).not.toHaveProperty("limit");
  });

  test("the body carries only existing search fields", async () => {
    const { runner, bodies } = recordingRunner();

    await run(
      {
        limit: 5,
        conversation_id: "conv-alpha",
        start_date: "2026-01-01T00:00:00.000Z",
        end_date: "2026-12-31T00:00:00.000Z",
      },
      runner,
    );

    expect(Object.keys(bodies[0] ?? {}).sort()).toEqual([
      "agent_id",
      "conversation_id",
      "end_date",
      "limit",
      "query",
      "search_mode",
      "start_date",
    ]);
    // `before`/`after` have no counterpart in the search stack; a body that
    // grew one would silently stop bounding anything.
    expect(bodies[0]).not.toHaveProperty("before");
    expect(bodies[0]).not.toHaveProperty("after");
  });

  test("all_agents omits agent_id from the body", async () => {
    const { runner, bodies } = recordingRunner();

    await run({ all_agents: true }, runner);

    expect(bodies[0]).not.toHaveProperty("agent_id");
  });

  test("the conversation filter reaches the backend", async () => {
    const response = await run({ conversation_id: "conv-beta" });

    // The conversation filter is a filter, not a scope: agent alpha owns no
    // `conv-beta`, so the answer is empty rather than beta's message.
    expect(response.success).toBe(true);
    expect(response.results).toEqual([]);

    const allAgents = await run({
      conversation_id: "conv-beta",
      all_agents: true,
    });
    expect(allAgents.results.length).toBe(1);
  });
});

describe("message_search failures never escape", () => {
  test("a throwing runner is reported as success: false", async () => {
    const response = await run({}, async () => {
      throw new Error("store exploded");
    });

    expect(response.success).toBe(false);
    expect(response.error).toBe("store exploded");
    expect(response.results).toEqual([]);
  });
});

describe("handleMessageSearchCommand dispatch", () => {
  /** Collects the detached task so a test can await it deterministically. */
  function collector(): {
    runDetachedListenerTask: RunDetachedListenerTask;
    names: string[];
    settle: () => Promise<void>;
  } {
    const tasks: (() => Promise<void>)[] = [];
    const names: string[] = [];
    return {
      names,
      runDetachedListenerTask: (name, task) => {
        names.push(name);
        tasks.push(task);
      },
      settle: async () => {
        for (const task of tasks) await task();
      },
    };
  }

  test("claims a well-formed request and returns true synchronously", () => {
    const { runDetachedListenerTask, names } = collector();

    const claimed = handleMessageSearchCommand(command(), {
      socket,
      safeSocketSend: send,
      runDetachedListenerTask,
    });

    expect(claimed).toBe(true);
    expect(names).toEqual(["message_search_command"]);
    // Detached: nothing has been sent yet, because the body has not run.
    expect(sent).toEqual([]);
  });

  test("declines anything else so the next family can claim it", () => {
    const { runDetachedListenerTask, names } = collector();

    for (const parsed of [
      { type: "usage_aggregate", request_id: "1", agent_id: "a" },
      { type: "message_search" },
      null,
    ]) {
      expect(
        handleMessageSearchCommand(parsed, {
          socket,
          safeSocketSend: send,
          runDetachedListenerTask,
        }),
      ).toBe(false);
    }
    expect(names).toEqual([]);
  });

  test("the detached task answers over the socket", async () => {
    const { runDetachedListenerTask, settle } = collector();

    handleMessageSearchCommand(command(), {
      socket,
      safeSocketSend: send,
      runDetachedListenerTask,
    });
    await settle();

    const response = sent.at(-1) as MessageSearchResponseMessage;
    expect(response.success).toBe(true);
    expect(response.request_id).toBe("search-1");
    // The dispatch path runs the production runner, which reaches the backend
    // this test constructed over its own temp store.
    expect(JSON.stringify(response)).toContain("alpha");
  });

  test("a refusing request is answered through the detached task", async () => {
    const { runDetachedListenerTask, settle } = collector();

    handleMessageSearchCommand(command({ runtime: {} }), {
      socket,
      safeSocketSend: send,
      runDetachedListenerTask,
    });
    await settle();

    const response = sent.at(-1) as MessageSearchResponseMessage;
    expect(response.success).toBe(false);
    expect(response.error).toBe(MESSAGE_SEARCH_SCOPE_REQUIRED_TEXT);
  });
});
