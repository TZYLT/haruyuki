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
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
import { isTopicListCommand } from "@/websocket/listener/topic-protocol-inbound";
import {
  handleTopicsProtocolCommand,
  resolveTopicConversationAccess,
  respondTopicList,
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

  test("a hidden conversation is readable", async () => {
    const { backend, agentId } = await localFixture();
    const hidden = await backend.createConversation({
      agent_id: agentId,
      hidden: true,
    } as never);
    const { send, sent } = collector();

    await respondTopicList(topicListCommand(hidden.id), backend, send);

    expect(sent.at(-1)).toMatchObject({
      success: true,
      conversation_id: hidden.id,
      markers: [],
    });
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
      } as unknown as Pick<Backend, "listConversations">,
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
    });
    expect(await resolveTopicConversationAccess(backend, hidden.id)).toEqual({
      status: "found",
      hidden: true,
      agentId,
    });
    // `default` is never listed, so it is answered without a query.
    expect(
      await resolveTopicConversationAccess(backend, "default", "a"),
    ).toEqual({ status: "found", hidden: false, agentId: "a" });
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
