/**
 * P-07 · `topic_list` over the app-server protocol (B-06a).
 *
 * The claim this file exists for is negative: reading a topic list must not
 * create a conversation. `LocalBackend.listTopics` reaches
 * `LocalStore.listLocalMessages`, which calls `ensureConversation`, so an
 * unknown id would otherwise leave a fresh `conversations/<key>` directory
 * behind. Every refusal case therefore counts that directory before and after.
 *
 * Blocks and markers projections beyond "one block, no markers" are B-06b's
 * subject; this file pins the existence gate, the hidden-read rule and the
 * response envelope.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend } from "@/backend";
import { __testSetBackend } from "@/backend";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { LocalBackend } from "@/backend/local/local-backend";
import type { LocalMessage } from "@/backend/local/local-message";
import {
  type LocalTopicTrimPorts,
  listLocalTopics,
} from "@/backend/local/local-topic-trim";
import {
  type LocalTopicMarker,
  listTopicBlocks,
} from "@/backend/local/topic-compaction";
import { HIDDEN_CONVERSATION_READ_ONLY } from "@/websocket/listener/hidden-conversation-guard";
import {
  isTopicListCommand,
  isTopicMarkCommand,
} from "@/websocket/listener/topic-protocol-inbound";
import {
  handleTopicsProtocolCommand,
  resolveTopicConversationAccess,
  respondTopicList,
  respondTopicMark,
  TOPIC_CONTEXT_EMPTY_TEXT,
  TOPIC_CONVERSATION_NOT_FOUND_TEXT,
  TOPIC_CONVERSATION_UNVERIFIED_TEXT,
  toTopicBlockWire,
  toTopicMarkerWire,
} from "./topics";

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
const temporaryDirectories: string[] = [];

function createStorageDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "listener-topics-"));
  temporaryDirectories.push(directory);
  return directory;
}

beforeEach(() => {
  // Topic settings resolve through the settings manager, which reads the
  // harness root: point it at this fixture's temp tree before any backend runs.
  process.env.HARUYUKI_HOME = createStorageDirectory();
});

afterEach(() => {
  __testSetBackend(null);
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function localFixture(): Promise<{
  backend: LocalBackend;
  storageDir: string;
  agentId: string;
}> {
  const storageDir = createStorageDirectory();
  const backend = new LocalBackend({
    storageDir,
    memfsEnabled: false,
    executionMode: "deterministic",
  });
  const agent = await backend.createAgent({ name: "Topics" });
  return { backend, storageDir, agentId: agent.id };
}

async function sendOneTurn(
  backend: LocalBackend,
  agentId: string,
  conversationId: string,
  content: string,
): Promise<void> {
  const stream = await backend.createConversationMessageStream(conversationId, {
    agent_id: agentId,
    messages: [{ role: "user", content }],
  });
  for await (const _chunk of stream) {
    // drain
  }
}

/** The directory count the "read must not create" regression compares. */
function conversationDirectoryCount(storageDir: string): number {
  try {
    return readdirSync(join(storageDir, "conversations")).length;
  } catch {
    return 0;
  }
}

function collector(): {
  send: (payload: unknown) => boolean;
  sent: Array<Record<string, unknown>>;
} {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    send(payload: unknown) {
      sent.push(payload as Record<string, unknown>);
      return true;
    },
  };
}

function topicListCommand(
  conversationId: string,
  agentId?: string,
): {
  type: "topic_list";
  request_id: string;
  conversation_id: string;
  agent_id?: string;
} {
  return {
    type: "topic_list",
    request_id: "req-1",
    conversation_id: conversationId,
    ...(agentId === undefined ? {} : { agent_id: agentId }),
  };
}

describe("isTopicListCommand", () => {
  test("accepts a well-formed command and rejects a malformed one", () => {
    expect(isTopicListCommand(topicListCommand("local-conv-1"))).toBe(true);
    expect(
      isTopicListCommand(topicListCommand("local-conv-1", "agent-1")),
    ).toBe(true);
    expect(
      isTopicListCommand({ ...topicListCommand(""), request_id: "r" }),
    ).toBe(false);
    expect(isTopicListCommand({ type: "topic_list", request_id: "r" })).toBe(
      false,
    );
    expect(isTopicListCommand({ ...topicListCommand("c"), agent_id: 7 })).toBe(
      false,
    );
    expect(isTopicListCommand(null)).toBe(false);
    // `topic_mark` is B-07a's command: this guard must not claim it.
    expect(
      isTopicListCommand({
        type: "topic_mark",
        request_id: "r",
        conversation_id: "c",
      }),
    ).toBe(false);
  });
});

describe("topic_list", () => {
  test("lists a conversation that has no markers as one block", async () => {
    const { backend, agentId } = await localFixture();
    await sendOneTurn(backend, agentId, "default", "first topic");
    const { send, sent } = collector();

    await respondTopicList(topicListCommand("default", agentId), backend, send);

    const response = sent.at(-1);
    expect(response).toMatchObject({
      type: "topic_list_response",
      request_id: "req-1",
      success: true,
      conversation_id: "default",
      markers: [],
    });
    expect((response?.blocks as unknown[]).length).toBe(1);
    expect(response?.context_message_count).toBeGreaterThan(0);
    // Compaction picker inputs are deliberately not on this wire.
    expect(response).not.toHaveProperty("retention_cap_tokens");
    expect(response).not.toHaveProperty("suggested_block_index");
  });

  test("an unknown conversation is refused and creates no directory", async () => {
    const { backend, storageDir } = await localFixture();
    const before = conversationDirectoryCount(storageDir);
    const { send, sent } = collector();

    await respondTopicList(
      topicListCommand("local-conv-missing"),
      backend,
      send,
    );

    expect(sent.at(-1)).toMatchObject({
      success: false,
      markers: [],
      blocks: [],
      error: TOPIC_CONVERSATION_NOT_FOUND_TEXT,
    });
    // The regression the existence gate exists for.
    expect(conversationDirectoryCount(storageDir)).toBe(before);
  });

  test("the implicit default conversation is refused without a proven agent", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    await sendOneTurn(backend, agentId, "default", "the real agent's context");
    const directoriesBefore = conversationDirectoryCount(storageDir);
    const { send, sent } = collector();

    // `default` is keyed per agent; `listTopics` creates the key it is handed.
    await respondTopicList(topicListCommand("default"), backend, send);
    expect(sent.at(-1)).toMatchObject({
      success: false,
      markers: [],
      error: TOPIC_CONVERSATION_UNVERIFIED_TEXT,
    });

    // An agent id naming no agent is a definitive `not_found`, not a lookup
    // that may fall through to `listTopics`.
    await respondTopicList(
      topicListCommand("default", "agent-that-does-not-exist"),
      backend,
      send,
    );
    expect(sent.at(-1)).toMatchObject({
      success: false,
      markers: [],
      error: TOPIC_CONVERSATION_NOT_FOUND_TEXT,
    });

    expect(conversationDirectoryCount(storageDir)).toBe(directoriesBefore);
  });

  test("a hidden conversation is readable", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    const hidden = await backend.createConversation({
      agent_id: agentId,
      hidden: true,
    } as never);
    const directoriesBefore = conversationDirectoryCount(storageDir);
    const { send, sent } = collector();

    await respondTopicList(topicListCommand(hidden.id), backend, send);

    expect(sent.at(-1)).toMatchObject({
      success: true,
      conversation_id: hidden.id,
      markers: [],
    });
    // Reading a hidden conversation is allowed; creating a directory is not.
    expect(conversationDirectoryCount(storageDir)).toBe(directoriesBefore);
  });

  test("a non-local backend answers not_supported", async () => {
    const backend = new FakeHeadlessBackend();
    const { send, sent } = collector();

    await respondTopicList(
      topicListCommand("local-conv-1"),
      backend as unknown as Backend,
      send,
    );

    const response = sent.at(-1);
    expect(response?.success).toBe(false);
    expect(String(response?.error)).toContain("not_supported");
  });

  test("the dispatcher claims topic_list and ignores other commands", async () => {
    const { backend, agentId } = await localFixture();
    await sendOneTurn(backend, agentId, "default", "hello");
    __testSetBackend(backend);
    const { send, sent } = collector();
    const detached: Array<Promise<void>> = [];
    const context = {
      socket: {} as never,
      // `SafeSocketSend` is `(socket, payload, errorType, context)`: the spy takes
      // the second argument, not the first.
      safeSocketSend: (_socket: unknown, payload: unknown) => send(payload),
      runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
        detached.push(task());
      },
    };

    expect(
      handleTopicsProtocolCommand(
        topicListCommand("default", agentId),
        context,
      ),
    ).toBe(true);
    expect(
      handleTopicsProtocolCommand(
        { type: "topic_mark", request_id: "r", conversation_id: "default" },
        context,
      ),
    ).toBe(false);

    await Promise.all(detached).catch((error) => {
      throw new Error(`detached task failed: ${String(error)}`);
    });
    expect(sent.length).toBe(1);
    expect(sent.at(-1)).toMatchObject({ type: "topic_list_response" });
  });
});

describe("resolveTopicConversationAccess", () => {
  test("reports missing for an id no list returns", async () => {
    const { backend } = await localFixture();
    expect(
      await resolveTopicConversationAccess(backend, "local-conv-absent"),
    ).toEqual({ status: "missing" });
  });

  test("reports unavailable instead of treating a failed lookup as absent", async () => {
    const access = await resolveTopicConversationAccess(
      {
        listConversations: async () => {
          throw new Error("backend offline");
        },
      } as unknown as Pick<Backend, "listConversations" | "retrieveAgent">,
      "local-conv-1",
    );
    expect(access.status).toBe("unavailable");
    // The refusal carries its own text — never the not_found one.
    expect(TOPIC_CONVERSATION_UNVERIFIED_TEXT).not.toBe(
      TOPIC_CONVERSATION_NOT_FOUND_TEXT,
    );
  });

  test("resolves the owning agent and the hidden annotation", async () => {
    const { backend, agentId } = await localFixture();
    const visible = await backend.createConversation({
      agent_id: agentId,
    } as never);
    const hidden = await backend.createConversation({
      agent_id: agentId,
      hidden: true,
    } as never);

    expect(await resolveTopicConversationAccess(backend, visible.id)).toEqual({
      status: "found",
      hidden: false,
      agentId,
      agentIdSource: "owner",
    });
    expect(await resolveTopicConversationAccess(backend, hidden.id)).toEqual({
      status: "found",
      hidden: true,
      agentId,
      agentIdSource: "owner",
    });
    // `default` is never listed, so the agent is the proof that it exists.
    expect(
      await resolveTopicConversationAccess(backend, "default", agentId),
    ).toEqual({
      status: "found",
      hidden: false,
      agentId,
      agentIdSource: "command",
    });
    expect(
      await resolveTopicConversationAccess(backend, "default", "agent-absent"),
    ).toEqual({ status: "missing" });
    expect(
      (await resolveTopicConversationAccess(backend, "default")).status,
    ).toBe("unavailable");
  });
});

/**
 * B-06b · the two projections.
 *
 * Where the cut points come from is `listTopicBlocks`' subject (covered by
 * `topic-compaction.test.ts`); what these cases pin is the wire contract on top
 * of them: a marker's boundary and its ending marker's anchor are two different
 * real message ids, an `anchor_index` of `null` (the evicted equivalent) travels
 * as `null` instead of being dropped or sentinelled, an absent `summary` is
 * omitted rather than invented, and no compaction-picker value rides along.
 */
describe("topic projections", () => {
  function message(id: string, role: "user" | "assistant"): LocalMessage {
    return {
      id,
      role,
      content: [{ type: "text", text: id }],
      timestamp: 0,
    } as LocalMessage;
  }

  /** `turns` turns of two messages: `u1, a1, u2, a2, …` (index `2n-2`/`2n-1`). */
  function conversation(turns: number): LocalMessage[] {
    const messages: LocalMessage[] = [];
    for (let turn = 1; turn <= turns; turn += 1) {
      messages.push(
        message(`u${turn}`, "user"),
        message(`a${turn}`, "assistant"),
      );
    }
    return messages;
  }

  function marker(
    id: string,
    title: string,
    anchorMessageId: string,
  ): LocalTopicMarker {
    return {
      id,
      title,
      createdBy: "agent",
      anchorMessageId,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
  }

  test("a marker without a section omits summary and carries a null anchor index", () => {
    const wire = toTopicMarkerWire(marker("t1", "Alpha", "a6"), null);

    // Every declared field is present, and `summary` is not: the key list is
    // additive, so "no section was written" never masquerades as an empty one.
    expect(wire).toEqual({
      id: "t1",
      title: "Alpha",
      created_by: "agent",
      anchor_message_id: "a6",
      anchor_index: null,
      created_at: "2026-01-01T00:00:00.000Z",
    });
    expect(wire).not.toHaveProperty("summary");
  });

  test("a section and a live anchor index both survive the projection", () => {
    const wire = toTopicMarkerWire(
      { ...marker("t2", "Beta", "a10"), summary: "### Beta" },
      19,
    );

    expect(wire.summary).toBe("### Beta");
    // `0` is a live position, not "missing": only `null` means evicted.
    expect(wire.anchor_index).toBe(19);
    expect(toTopicMarkerWire(marker("t3", "Gamma", "u1"), 0).anchor_index).toBe(
      0,
    );
  });

  test("two markers cut the context into blocks whose boundary and anchor ids differ", () => {
    const messages = conversation(10);
    const blocks = listTopicBlocks(messages, [
      marker("t1", "Alpha", "a6"),
      marker("t2", "Beta", "a10"),
    ]).map(toTopicBlockWire);
    const messageIds = new Set(messages.map((entry) => entry.id));

    // Two marked boundaries plus the trailing open topic: the block count is
    // decided by `listTopicBlocks`, so the wire can only report what it decided.
    expect(blocks).toHaveLength(3);
    expect(blocks.map((block) => block.title)).toEqual(["Alpha", "Beta", null]);
    expect(blocks.map((block) => block.index)).toEqual([1, 2, 3]);

    for (const block of blocks) {
      expect(messageIds.has(block.boundary_message_id)).toBe(true);
      expect(block.end_index).toBeGreaterThan(block.start_index);
      if (block.marker_id === null) continue;
      expect(block.anchor_message_id).not.toBeNull();
      expect(messageIds.has(block.anchor_message_id ?? "")).toBe(true);
      // The marker names where the topic *ended* being written; the block starts
      // at the earlier, effective boundary. Same value would mean a recompute.
      expect(block.boundary_message_id).not.toBe(block.anchor_message_id);
    }

    // The trailing block has no ending marker: the keys that describe one are
    // null or absent, never filled in.
    const trailing = blocks.at(-1);
    expect(trailing?.marker_id).toBeNull();
    expect(trailing?.created_by).toBeNull();
    expect(trailing?.anchor_message_id).toBeNull();
    expect(trailing).not.toHaveProperty("tagged_at");
    expect(trailing?.absorbed_titles).toEqual([]);
    // A marked block does carry its marker's write time.
    expect(blocks[0]?.tagged_at).toBe("2026-01-01T00:00:00.000Z");
  });

  test("an evicted anchor reaches the wire as null, with its id intact", () => {
    const ports: LocalTopicTrimPorts = {
      resolveAgentId: () => "agent-1",
      listMessages: () => conversation(6),
      // The second marker's anchor was folded away by a compaction: `listTopics`
      // is what decides that, so this is the value the projection must carry.
      readMarkers: () => [
        marker("t1", "Alpha", "a6"),
        marker("t2", "Trimmed away", "gone-from-context"),
      ],
      contextWindow: () => undefined,
      compactionSettings: () => ({ slidingWindowPercentage: 0.3 }),
      rewrite: () => {
        throw new Error("the topic list never writes");
      },
      refreshFrozenPrefix: async () => {
        throw new Error("the topic list never rewrites");
      },
    };
    const list = listLocalTopics(ports, { conversationId: "default" });
    const wire = list.markers.map((view) =>
      toTopicMarkerWire(view.marker, view.anchorIndex),
    );

    expect(wire.map((entry) => entry.anchor_index).slice(0, 2)).toEqual([
      11,
      null,
    ]);
    // `null` is the evicted marker's position, not its identity: the anchor id
    // it was written against is still reported verbatim.
    expect(wire[1]?.anchor_message_id).toBe("gone-from-context");
    expect(wire[1]?.title).toBe("Trimmed away");
    expect(wire[1]).not.toHaveProperty("summary");
  });

  test("topic_list end to end: two marks, real message ids, no picker values", async () => {
    const { backend, agentId } = await localFixture();
    for (const content of ["one", "two", "three", "four", "five"]) {
      await sendOneTurn(backend, agentId, "default", content);
    }
    backend.markTopic({
      conversationId: "default",
      agentId,
      title: "First",
      createdBy: "user",
    });
    await sendOneTurn(backend, agentId, "default", "six");
    backend.markTopic({
      conversationId: "default",
      agentId,
      title: "Second",
      createdBy: "user",
    });
    const { send, sent } = collector();

    await respondTopicList(topicListCommand("default", agentId), backend, send);

    const response = sent.at(-1);
    const markers = response?.markers as Array<Record<string, unknown>>;
    const blocks = response?.blocks as Array<Record<string, unknown>>;

    expect(markers.map((entry) => entry.title)).toEqual(["First", "Second"]);
    expect(markers.map((entry) => typeof entry.anchor_message_id)).toEqual([
      "string",
      "string",
    ]);
    // Both anchors are still in the context, so neither index is null — and an
    // index, not a sentinel, is what a client reads.
    expect(markers.map((entry) => typeof entry.anchor_index)).toEqual([
      "number",
      "number",
    ]);
    expect(markers.every((entry) => !("summary" in entry))).toBe(true);

    expect(blocks.length).toBeGreaterThanOrEqual(2);
    expect(blocks.length).toBeLessThanOrEqual(3);
    const anchorIds = new Set(markers.map((entry) => entry.anchor_message_id));
    for (const block of blocks) {
      expect(typeof block.boundary_message_id).toBe("string");
      if (block.marker_id === null) {
        expect(block.anchor_message_id).toBeNull();
        continue;
      }
      expect(block.boundary_message_id).not.toBe(block.anchor_message_id);
      expect(anchorIds.has(block.anchor_message_id)).toBe(true);
    }

    expect(response).not.toHaveProperty("retention_cap_tokens");
    expect(response).not.toHaveProperty("suggested_block_index");
    expect(response).not.toHaveProperty("context_window");
  });
});
/**
 * B-07a · `topic_mark`, the write path.
 *
 * Three claims, each asserted on a side effect rather than on the reply: a
 * refusal writes no transcript bytes and creates no conversation directory, a
 * success appends exactly one `topic` row, and a failing hidden/existence
 * lookup refuses instead of falling back to "writable". The reply is checked
 * too, but the reply is second-hand evidence — the bytes and the directory are
 * the effects themselves.
 */
describe("topic_mark", () => {
  /**
   * `conversations/<base64url(conversation:<id>)>/messages.jsonl`, the layout
   * `LocalStore` uses. `"default"` keys by agent instead of by id.
   */
  function transcriptPath(
    storageDir: string,
    conversationId: string,
    agentId: string,
  ): string {
    const key =
      conversationId === "default"
        ? `default:${agentId}`
        : `conversation:${conversationId}`;
    return join(
      storageDir,
      "conversations",
      Buffer.from(key).toString("base64url"),
      "messages.jsonl",
    );
  }

  /** Byte size of a transcript, or `null` when there is no file at all. */
  function transcriptBytes(path: string): number | null {
    try {
      return statSync(path).size;
    } catch {
      return null;
    }
  }

  /** The `topic` rows a transcript holds, so a refused write can be told from a silent one. */
  function topicRows(
    storageDir: string,
    conversationId: string,
    agentId: string,
  ) {
    const path = transcriptPath(storageDir, conversationId, agentId);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.type === "topic");
  }

  function topicMarkCommand(
    conversationId: string,
    title: string,
    extra: { agentId?: string; summary?: string } = {},
  ) {
    return {
      type: "topic_mark" as const,
      request_id: "req-mark-1",
      conversation_id: conversationId,
      title,
      ...(extra.agentId === undefined ? {} : { agent_id: extra.agentId }),
      ...(extra.summary === undefined ? {} : { summary: extra.summary }),
    };
  }

  test("marks the current context and reports the anchor it wrote", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    await sendOneTurn(backend, agentId, "default", "first topic");
    const { send, sent } = collector();

    await respondTopicMark(
      topicMarkCommand("default", "Deployment pipeline", {
        agentId,
        summary: "How releases are cut",
      }),
      backend,
      send,
    );

    const response = sent.at(-1);
    expect(response).toMatchObject({
      type: "topic_mark_response",
      request_id: "req-mark-1",
      success: true,
      conversation_id: "default",
    });
    expect(typeof response?.marker_id).toBe("string");
    expect(typeof response?.anchor_message_id).toBe("string");
    expect(response?.context_message_count).toBeGreaterThan(0);
    // The first marker in a conversation has no predecessor: `null`, not `0`.
    expect(response?.turns_since_previous).toBeNull();
    // A write never reports blocks; the client re-issues `topic_list`.
    expect(response).not.toHaveProperty("blocks");
    // Every key is snake_case on the wire (51-5 §7.4).
    expect(JSON.stringify(response)).not.toMatch(
      /"(requestId|conversationId|markerId|anchorMessageId)"/,
    );

    const rows = topicRows(storageDir, "default", agentId);
    expect(rows).toHaveLength(1);
    // A person on a client wrote it, not the model.
    expect(rows[0]).toMatchObject({
      type: "topic",
      title: "Deployment pipeline",
      summary: "How releases are cut",
      createdBy: "user",
    });
    expect(rows[0]?.anchorMessageId).toBe(response?.anchor_message_id);
  });

  test("a hidden conversation is refused and its transcript does not change", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    const hidden = await backend.createConversation({
      agent_id: agentId,
      hidden: true,
    } as never);
    const transcript = transcriptPath(storageDir, hidden.id, agentId);
    const bytesBefore = transcriptBytes(transcript);
    const directoriesBefore = conversationDirectoryCount(storageDir);
    const { send, sent } = collector();

    await respondTopicMark(
      topicMarkCommand(hidden.id, "Should never land", { agentId }),
      backend,
      send,
    );

    expect(sent.at(-1)).toMatchObject({
      type: "topic_mark_response",
      success: false,
      marker_id: null,
      anchor_message_id: null,
      error: HIDDEN_CONVERSATION_READ_ONLY,
    });
    // The two side effects, not the reply: no bytes appended, no directory made.
    expect(transcriptBytes(transcript)).toBe(bytesBefore);
    expect(topicRows(storageDir, hidden.id, agentId)).toEqual([]);
    expect(conversationDirectoryCount(storageDir)).toBe(directoriesBefore);
  });

  test("an unknown conversation is refused and creates no directory", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    const before = conversationDirectoryCount(storageDir);
    const { send, sent } = collector();

    await respondTopicMark(
      topicMarkCommand("local-conv-missing", "Nope"),
      backend,
      send,
    );

    expect(sent.at(-1)).toMatchObject({
      success: false,
      marker_id: null,
      context_message_count: 0,
      error: TOPIC_CONVERSATION_NOT_FOUND_TEXT,
    });
    // The gate exists because `markTopic` would create the conversation.
    expect(conversationDirectoryCount(storageDir)).toBe(before);
    expect(
      transcriptBytes(
        transcriptPath(storageDir, "local-conv-missing", agentId),
      ),
    ).toBeNull();
  });

  test("the implicit default conversation with an unproven agent writes nothing", async () => {
    const { backend, storageDir } = await localFixture();
    const directoriesBefore = conversationDirectoryCount(storageDir);
    const { send, sent } = collector();
    // `markTopic` creates `default:<agent>` before the empty-context gate, so
    // the gate must stop an unproven agent first.
    const ghostTranscript = transcriptPath(
      storageDir,
      "default",
      "ghost-agent",
    );
    await respondTopicMark(
      topicMarkCommand("default", "Ghost", { agentId: "ghost-agent" }),
      backend,
      send,
    );
    expect(sent.at(-1)).toMatchObject({
      success: false,
      marker_id: null,
      error: TOPIC_CONVERSATION_NOT_FOUND_TEXT,
    });
    expect(conversationDirectoryCount(storageDir)).toBe(directoriesBefore);
    expect(transcriptBytes(ghostTranscript)).toBeNull();
  });

  test("a verified conversation with an empty context is refused", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    // Exists (so the existence gate passes) but has no message to anchor to.
    const empty = await backend.createConversation({
      agent_id: agentId,
    } as never);
    const transcript = transcriptPath(storageDir, empty.id, agentId);
    const bytesBefore = transcriptBytes(transcript);
    const { send, sent } = collector();

    await respondTopicMark(
      topicMarkCommand(empty.id, "Nothing here yet", { agentId }),
      backend,
      send,
    );

    // A different refusal from `not_found`: the conversation was verified, the
    // context was not empty-shaped.
    expect(sent.at(-1)).toMatchObject({
      success: false,
      error: TOPIC_CONTEXT_EMPTY_TEXT,
      marker_id: null,
    });
    expect(sent.at(-1)?.error).not.toBe(TOPIC_CONVERSATION_NOT_FOUND_TEXT);
    expect(transcriptBytes(transcript)).toBe(bytesBefore);
    expect(topicRows(storageDir, empty.id, agentId)).toEqual([]);
  });

  test("a 61-character title is refused by the tool's own validator", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    await sendOneTurn(backend, agentId, "default", "some context");
    const { send, sent } = collector();

    await respondTopicMark(
      topicMarkCommand("default", "x".repeat(61), { agentId }),
      backend,
      send,
    );

    const error = String(sent.at(-1)?.error);
    expect(sent.at(-1)?.success).toBe(false);
    // The copy is `validateTopicMarkArgs`', not a second paraphrase here.
    expect(error).toContain("61 characters");
    expect(error).toContain("the maximum is 60");
    expect(topicRows(storageDir, "default", agentId)).toEqual([]);
  });

  test("the same anchor can be marked twice (D6), and both rows land", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    await sendOneTurn(backend, agentId, "default", "only turn");
    const first = collector();
    const second = collector();

    await respondTopicMark(
      topicMarkCommand("default", "Alpha", { agentId }),
      backend,
      first.send,
    );
    await respondTopicMark(
      topicMarkCommand("default", "Alpha corrected", { agentId }),
      backend,
      second.send,
    );

    // No new message arrived, so both markers point at the same one — and both
    // are written. The agent-side tool refuses this; the user path does not.
    expect(first.sent.at(-1)?.success).toBe(true);
    expect(second.sent.at(-1)?.success).toBe(true);
    expect(second.sent.at(-1)?.anchor_message_id).toBe(
      first.sent.at(-1)?.anchor_message_id,
    );
    expect(second.sent.at(-1)?.marker_id).not.toBe(
      first.sent.at(-1)?.marker_id,
    );
    expect(second.sent.at(-1)?.turns_since_previous).toBe(0);

    const rows = topicRows(storageDir, "default", agentId);
    expect(rows.map((row) => row.title)).toEqual(["Alpha", "Alpha corrected"]);
  });

  test("a failed existence lookup refuses instead of writing (R13, fail-closed)", async () => {
    const { backend, storageDir, agentId } = await localFixture();
    // Not `default`: that id is answered without a query (the local list
    // filters it out), so only a real conversation exercises the lookup.
    const conversation = await backend.createConversation({
      agent_id: agentId,
    } as never);
    await sendOneTurn(backend, agentId, conversation.id, "real context");
    const transcript = transcriptPath(storageDir, conversation.id, agentId);
    const bytesBefore = transcriptBytes(transcript);
    const directoriesBefore = conversationDirectoryCount(storageDir);
    const { send, sent } = collector();

    // The shared `isHiddenConversation` guard would treat this failure as "not
    // hidden" and let the write through. This path must not: an unanswerable
    // lookup is a refusal.
    const failing = backend as unknown as {
      listConversations: (body: unknown) => Promise<never>;
    };
    const original = failing.listConversations;
    failing.listConversations = async () => {
      throw new Error("backend offline");
    };
    try {
      await respondTopicMark(
        topicMarkCommand(conversation.id, "Must not be written", { agentId }),
        backend,
        send,
      );
    } finally {
      failing.listConversations = original;
    }

    expect(sent.at(-1)).toMatchObject({
      success: false,
      marker_id: null,
      anchor_message_id: null,
      error: TOPIC_CONVERSATION_UNVERIFIED_TEXT,
    });
    expect(transcriptBytes(transcript)).toBe(bytesBefore);
    expect(topicRows(storageDir, conversation.id, agentId)).toEqual([]);
    expect(conversationDirectoryCount(storageDir)).toBe(directoriesBefore);
  });

  test("a non-local backend answers not_supported and writes nothing", async () => {
    const backend = new FakeHeadlessBackend();
    const { send, sent } = collector();

    await respondTopicMark(
      topicMarkCommand("local-conv-1", "Title"),
      backend as unknown as Backend,
      send,
    );

    expect(sent.at(-1)?.success).toBe(false);
    expect(String(sent.at(-1)?.error)).toContain("not_supported");
  });

  test("the dispatcher claims a well-formed topic_mark and refuses a malformed one", async () => {
    const { backend, agentId } = await localFixture();
    await sendOneTurn(backend, agentId, "default", "hello");
    __testSetBackend(backend);
    const { send, sent } = collector();
    const detached: Array<Promise<void>> = [];
    const context = {
      socket: {} as never,
      safeSocketSend: (_socket: unknown, payload: unknown) => send(payload),
      runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
        detached.push(task());
      },
    };

    // No `title`: a shape failure, so the guard must not claim it.
    expect(
      handleTopicsProtocolCommand(
        { type: "topic_mark", request_id: "r", conversation_id: "default" },
        context,
      ),
    ).toBe(false);
    expect(
      handleTopicsProtocolCommand(
        // `agent_id` names the conversation `default` belongs to; without it the
        // context resolves to a different agent and looks empty.
        topicMarkCommand("default", "Claimed", { agentId }),
        context,
      ),
    ).toBe(true);

    await Promise.all(detached);
    expect(sent.at(-1)).toMatchObject({
      type: "topic_mark_response",
      success: true,
    });
  });
});

describe("isTopicMarkCommand", () => {
  test("accepts a well-formed command and rejects the shapes the handler dereferences", () => {
    const valid = {
      type: "topic_mark",
      request_id: "r",
      conversation_id: "c",
      title: "A topic",
    };
    expect(isTopicMarkCommand(valid)).toBe(true);
    expect(isTopicMarkCommand({ ...valid, summary: "section" })).toBe(true);
    expect(isTopicMarkCommand({ ...valid, agent_id: "a" })).toBe(true);

    expect(isTopicMarkCommand({ ...valid, title: "" })).toBe(false);
    expect(isTopicMarkCommand({ ...valid, title: 7 })).toBe(false);
    expect(isTopicMarkCommand({ ...valid, summary: 7 })).toBe(false);
    expect(isTopicMarkCommand({ ...valid, conversation_id: "" })).toBe(false);
    expect(
      isTopicMarkCommand({
        type: "topic_list",
        request_id: "r",
        conversation_id: "c",
      }),
    ).toBe(false);
    expect(isTopicMarkCommand(null)).toBe(false);
    // The list guard must not claim the mark command, and vice versa.
    expect(isTopicListCommand(valid)).toBe(false);
  });
});
