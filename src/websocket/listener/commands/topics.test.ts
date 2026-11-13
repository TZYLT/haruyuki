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
import { isTopicListCommand } from "@/websocket/listener/topic-protocol-inbound";
import {
  handleTopicsProtocolCommand,
  resolveTopicConversationAccess,
  respondTopicList,
  TOPIC_CONVERSATION_NOT_FOUND_TEXT,
  TOPIC_CONVERSATION_UNVERIFIED_TEXT,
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
