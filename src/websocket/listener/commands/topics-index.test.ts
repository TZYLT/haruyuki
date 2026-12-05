/**
 * `topic_index`: the agent-wide topic index over the app-server protocol.
 *
 * The command exists because a desktop client cannot fan out `/topic list`
 * itself without holding every conversation id: the engine already keeps a
 * per-agent derived index (`queryTopicIndex`), and this is its read wire.
 *
 * The claims this file pins:
 *
 * 1. **Agent scope is the index file.** Another agent's markers are never in the
 *    answer, and an entry whose recorded agent disagrees with the requested one
 *    is dropped even when a hand-edited file contains it.
 * 2. **Hidden conversations are counted, never quoted.** Titles and sections of
 *    hidden conversations must not appear anywhere in the response.
 * 3. **Paging is bounded and stable.** A page is at most `limit` rows, the
 *    continuation is a keyset cursor (not an offset), and a marker written
 *    between two pages neither duplicates nor skips a row.
 * 4. **Invalid values are answered, not dropped.** The guard claims the
 *    envelope; the handler refuses out-of-range values with a readable reason.
 *
 * The fixtures are written as raw transcript rows (the reader's own view), and
 * every call passes an explicit temporary storage root — nothing here may reach
 * the real `~/.haruyuki/lc-local-backend`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __testSetBackend } from "@/backend";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { LocalBackend } from "@/backend/local/local-backend";
import {
  refreshTopicIndexForConversation,
  topicIndexPath,
} from "@/backend/local/topic-index";
import type { TopicIndexCommand } from "@/types/topic-protocol";
import { isTopicIndexCommand } from "@/websocket/listener/topic-protocol-inbound";
import {
  handleTopicsProtocolCommand,
  TOPICS_LOCAL_BACKEND_REQUIRED_TEXT,
} from "./topics";
import {
  respondTopicIndex,
  TOPIC_INDEX_DEFAULT_LIMIT,
  TOPIC_INDEX_INVALID_CURSOR_TEXT,
  TOPIC_INDEX_INVALID_DAYS_TEXT,
  TOPIC_INDEX_INVALID_KEYWORD_TEXT,
  TOPIC_INDEX_INVALID_LIMIT_TEXT,
  TOPIC_INDEX_LOCAL_BACKEND_REQUIRED_TEXT,
  TOPIC_INDEX_MAX_KEYWORD_CHARS,
  TOPIC_INDEX_MAX_LIMIT,
} from "./topics-index";

const AGENT_ID = "agent-alpha";
const OTHER_AGENT_ID = "agent-beta";
const CONVERSATION_ID = "conv-alpha-1";
const OTHER_CONVERSATION_ID = "conv-alpha-2";
const HIDDEN_CONVERSATION_ID = "conv-alpha-hidden";
const OTHER_AGENT_CONVERSATION_ID = "conv-beta-1";
const DAY_MS = 24 * 60 * 60 * 1000;

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
const temporaryDirectories: string[] = [];

function createStorageDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "listener-topic-index-"));
  temporaryDirectories.push(directory);
  return directory;
}

beforeEach(() => {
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

interface TopicRowInput {
  id: string;
  title: string;
  createdAt: string;
  createdBy?: "agent" | "user" | "summarizer";
  summary?: string;
  anchorMessageId?: string | null;
}

function topicRow(input: TopicRowInput): Record<string, unknown> {
  return {
    type: "topic",
    id: input.id,
    parentId: null,
    timestamp: input.createdAt,
    title: input.title,
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    createdBy: input.createdBy ?? "user",
    anchorMessageId: input.anchorMessageId ?? null,
    turnsSincePrevious: 1,
  };
}

function sessionHeader(conversationId: string): Record<string, unknown> {
  return {
    type: "session",
    version: 3,
    id: conversationId,
    timestamp: new Date(0).toISOString(),
    cwd: "C:\\fixture",
  };
}

interface ConversationFixture {
  id: string;
  agentId?: string;
  hidden?: boolean;
  inContextMessageIds?: string[];
}

function conversationDirectoryPath(
  storageDir: string,
  conversation: ConversationFixture,
): string {
  const key = Buffer.from(
    `${conversation.agentId ?? AGENT_ID}:${conversation.id}`,
  ).toString("base64url");
  return join(storageDir, "conversations", key);
}

function writeConversation(
  storageDir: string,
  conversation: ConversationFixture,
  rows: readonly Record<string, unknown>[],
): void {
  const directory = conversationDirectoryPath(storageDir, conversation);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "conversation.json"),
    `${JSON.stringify({
      id: conversation.id,
      agent_id: conversation.agentId ?? AGENT_ID,
      ...(conversation.hidden === undefined
        ? {}
        : { hidden: conversation.hidden }),
      in_context_message_ids: conversation.inContextMessageIds ?? [],
    })}\n`,
    "utf8",
  );
  writeFileSync(
    join(directory, "messages.jsonl"),
    `${[sessionHeader(conversation.id), ...rows]
      .map((row) => JSON.stringify(row))
      .join("\n")}\n`,
    "utf8",
  );
}

function appendRows(
  storageDir: string,
  conversation: ConversationFixture,
  rows: readonly Record<string, unknown>[],
): void {
  appendFileSync(
    join(conversationDirectoryPath(storageDir, conversation), "messages.jsonl"),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
    "utf8",
  );
}

function isoAgo(milliseconds: number): string {
  return new Date(Date.now() - milliseconds).toISOString();
}

const VISIBLE_CONVERSATION: ConversationFixture = {
  id: CONVERSATION_ID,
  inContextMessageIds: ["m-new"],
};
const SECOND_CONVERSATION: ConversationFixture = {
  id: OTHER_CONVERSATION_ID,
  inContextMessageIds: ["m-2"],
};
const HIDDEN_CONVERSATION: ConversationFixture = {
  id: HIDDEN_CONVERSATION_ID,
  hidden: true,
};
const OTHER_AGENT_CONVERSATION: ConversationFixture = {
  id: OTHER_AGENT_CONVERSATION_ID,
  agentId: OTHER_AGENT_ID,
};

/**
 * One alpha conversation with a fresh and an aged marker, a second alpha
 * conversation, a hidden alpha conversation, and one beta conversation.
 */
function seededStorage(): string {
  const storageDir = createStorageDirectory();
  writeConversation(storageDir, VISIBLE_CONVERSATION, [
    topicRow({
      id: "t-old",
      title: "Ancient history",
      createdAt: isoAgo(30 * DAY_MS),
      anchorMessageId: "m-old",
    }),
    topicRow({
      id: "t-new",
      title: "Deployment pipeline",
      createdAt: isoAgo(60 * 60 * 1000),
      summary: "Rollout plan and approvals",
      anchorMessageId: "m-new",
    }),
  ]);
  writeConversation(storageDir, SECOND_CONVERSATION, [
    topicRow({
      id: "t-2",
      title: "Release checklist",
      createdAt: isoAgo(2 * DAY_MS),
      anchorMessageId: "m-2",
    }),
  ]);
  writeConversation(storageDir, HIDDEN_CONVERSATION, [
    topicRow({
      id: "h-1",
      title: "Private reflection topic",
      createdAt: isoAgo(3 * DAY_MS),
      summary: "Private reflection section",
      anchorMessageId: "m-h",
    }),
  ]);
  writeConversation(storageDir, OTHER_AGENT_CONVERSATION, [
    topicRow({
      id: "b-1",
      title: "Someone else's topic",
      createdAt: isoAgo(60 * 60 * 1000),
      anchorMessageId: "m-b",
    }),
  ]);
  refreshTopicIndexForConversation(AGENT_ID, CONVERSATION_ID, storageDir);
  refreshTopicIndexForConversation(AGENT_ID, OTHER_CONVERSATION_ID, storageDir);
  refreshTopicIndexForConversation(
    AGENT_ID,
    HIDDEN_CONVERSATION_ID,
    storageDir,
  );
  refreshTopicIndexForConversation(
    OTHER_AGENT_ID,
    OTHER_AGENT_CONVERSATION_ID,
    storageDir,
  );
  return storageDir;
}

function localBackend(storageDir: string): LocalBackend {
  return new LocalBackend({
    storageDir,
    memfsEnabled: false,
    executionMode: "deterministic",
  });
}

function indexCommand(
  overrides: Partial<TopicIndexCommand> = {},
): TopicIndexCommand {
  return {
    type: "topic_index",
    request_id: "req-1",
    agent_id: AGENT_ID,
    ...overrides,
  };
}

function collector(): {
  sent: Array<Record<string, unknown>>;
  send: (payload: unknown) => boolean;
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

function entryIds(response: Record<string, unknown> | undefined): string[] {
  return (response?.entries as Array<{ topic_id: string }>).map(
    (entry) => entry.topic_id,
  );
}

describe("isTopicIndexCommand", () => {
  test("claims the envelope and leaves value ranges to the handler", () => {
    expect(isTopicIndexCommand(indexCommand())).toBe(true);
    expect(
      isTopicIndexCommand(
        indexCommand({ keyword: "deploy", days: 7, limit: 5, cursor: "abc" }),
      ),
    ).toBe(true);
    // Out-of-range values are still this command: the handler must answer them
    // with a reason instead of letting the router drop the frame.
    expect(isTopicIndexCommand(indexCommand({ limit: 0 }))).toBe(true);
    expect(isTopicIndexCommand(indexCommand({ days: -1 }))).toBe(true);
    expect(isTopicIndexCommand(indexCommand({ cursor: "not-a-cursor" }))).toBe(
      true,
    );
  });

  test("rejects a frame whose shape the handler cannot dereference", () => {
    expect(isTopicIndexCommand(null)).toBe(false);
    expect(isTopicIndexCommand({ type: "topic_index" })).toBe(false);
    expect(isTopicIndexCommand(indexCommand({ request_id: "" }))).toBe(false);
    expect(
      isTopicIndexCommand({
        ...indexCommand(),
        agent_id: undefined,
      } as unknown),
    ).toBe(false);
    expect(isTopicIndexCommand(indexCommand({ agent_id: "" as never }))).toBe(
      false,
    );
    expect(
      isTopicIndexCommand({ ...indexCommand(), keyword: 7 } as unknown),
    ).toBe(false);
    expect(
      isTopicIndexCommand({ ...indexCommand(), limit: "5" } as unknown),
    ).toBe(false);
    // The other two topic commands are not this one.
    expect(isTopicIndexCommand({ type: "topic_list" })).toBe(false);
    expect(isTopicIndexCommand({ type: "topic_mark" })).toBe(false);
  });
});

describe("topic_index", () => {
  test("reads the agent's markers newest first with counts, not hidden content", async () => {
    const storageDir = seededStorage();
    const { send, sent } = collector();

    await respondTopicIndex(indexCommand(), localBackend(storageDir), send);

    const response = sent.at(-1);
    expect(response).toMatchObject({
      type: "topic_index_response",
      request_id: "req-1",
      success: true,
      agent_id: AGENT_ID,
      total: 3,
      has_more: false,
      next_cursor: null,
      hidden_conversations: 1,
      hidden_markers: 1,
    });
    expect(entryIds(response)).toEqual(["t-new", "t-2", "t-old"]);
    const first = (response?.entries as Array<Record<string, unknown>>)[0];
    expect(first).toMatchObject({
      conversation_id: CONVERSATION_ID,
      topic_id: "t-new",
      title: "Deployment pipeline",
      created_by: "user",
      anchor_message_id: "m-new",
      section: "Rollout plan and approvals",
      evicted: false,
    });
    // The hidden conversation's marker is counted but its text is not on the
    // wire at all — the assertion is on the serialized response, not on one key.
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain("Private reflection topic");
    expect(serialized).not.toContain("Private reflection section");
    expect(serialized).not.toContain(HIDDEN_CONVERSATION_ID);
    // `t-old`'s anchor left the context, so the entry reports the eviction.
    const oldest = (response?.entries as Array<Record<string, unknown>>)[2];
    expect(oldest).toMatchObject({ topic_id: "t-old", evicted: true });
    expect(oldest).not.toHaveProperty("section");
  });

  test("another agent's index is never returned", async () => {
    const storageDir = seededStorage();
    const backend = localBackend(storageDir);
    const { send, sent } = collector();

    await respondTopicIndex(indexCommand(), backend, send);
    expect(entryIds(sent.at(-1))).not.toContain("b-1");

    await respondTopicIndex(
      indexCommand({ request_id: "req-2", agent_id: OTHER_AGENT_ID }),
      localBackend(storageDir),
      send,
    );
    expect(entryIds(sent.at(-1))).toEqual(["b-1"]);
    expect(sent.at(-1)?.total).toBe(1);
  });

  test("drops an entry whose recorded agent disagrees, even in a hand-edited file", async () => {
    const storageDir = seededStorage();
    const path = topicIndexPath(storageDir, AGENT_ID);
    const file = JSON.parse(readFileSync(path, "utf8")) as {
      conversations: Record<
        string,
        { entries: Array<Record<string, unknown>> }
      >;
    };
    const record = Object.values(file.conversations)[0];
    if (record === undefined) throw new Error("fixture index has no record");
    record.entries.push({
      conversationId: CONVERSATION_ID,
      agentId: OTHER_AGENT_ID,
      topicId: "foreign-entry",
      title: "Belongs to beta",
      createdAt: isoAgo(30 * 60 * 1000),
      anchorMessageId: null,
      createdBy: "agent",
      hidden: false,
      evicted: false,
    });
    writeFileSync(path, `${JSON.stringify(file)}\n`, "utf8");
    const { send, sent } = collector();

    await respondTopicIndex(indexCommand(), localBackend(storageDir), send);

    expect(entryIds(sent.at(-1))).not.toContain("foreign-entry");
    expect(JSON.stringify(sent.at(-1))).not.toContain("Belongs to beta");
  });

  test("filters by keyword and age, counting hidden matches the same way", async () => {
    const storageDir = seededStorage();
    const backend = localBackend(storageDir);
    const { send, sent } = collector();

    await respondTopicIndex(
      indexCommand({ request_id: "kw", keyword: "deploy" }),
      backend,
      send,
    );
    expect(entryIds(sent.at(-1))).toEqual(["t-new"]);
    expect(sent.at(-1)?.hidden_markers).toBe(0);

    await respondTopicIndex(
      indexCommand({ request_id: "age", days: 7 }),
      backend,
      send,
    );
    expect(entryIds(sent.at(-1))).toEqual(["t-new", "t-2"]);
    expect(sent.at(-1)).toMatchObject({
      hidden_conversations: 1,
      hidden_markers: 1,
    });

    await respondTopicIndex(
      indexCommand({ request_id: "none", keyword: "nothing-matches" }),
      backend,
      send,
    );
    expect(entryIds(sent.at(-1))).toEqual([]);
    expect(sent.at(-1)).toMatchObject({
      total: 0,
      has_more: false,
      next_cursor: null,
    });
  });

  test("answers an empty index for an agent with no markers", async () => {
    const storageDir = seededStorage();
    const { send, sent } = collector();

    await respondTopicIndex(
      indexCommand({ agent_id: "agent-with-nothing" }),
      localBackend(storageDir),
      send,
    );

    expect(sent.at(-1)).toMatchObject({
      success: true,
      agent_id: "agent-with-nothing",
      entries: [],
      total: 0,
      hidden_conversations: 0,
      hidden_markers: 0,
    });
  });

  test("a page is bounded and the cursor walks every row exactly once", async () => {
    const storageDir = seededStorage();
    const backend = localBackend(storageDir);
    const { send, sent } = collector();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      await respondTopicIndex(
        indexCommand({
          request_id: `page-${page}`,
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        }),
        backend,
        send,
      );
      const response = sent.at(-1);
      expect(response?.entries).toHaveLength(1);
      expect(response?.total).toBe(3);
      seen.push(...entryIds(response));
      const next = response?.next_cursor as string | null;
      if (next === null) break;
      cursor = next;
    }
    expect(seen).toEqual(["t-new", "t-2", "t-old"]);
    expect(sent.at(-1)).toMatchObject({ has_more: false, next_cursor: null });
  });

  test("a marker written between two pages neither duplicates nor skips a row", async () => {
    const storageDir = seededStorage();
    const backend = localBackend(storageDir);
    const { send, sent } = collector();

    await respondTopicIndex(
      indexCommand({ request_id: "p1", limit: 1 }),
      backend,
      send,
    );
    const firstPage = sent.at(-1);
    expect(entryIds(firstPage)).toEqual(["t-new"]);
    const cursor = firstPage?.next_cursor as string;

    // A newer marker lands while the caller holds the page-1 cursor.
    appendRows(storageDir, VISIBLE_CONVERSATION, [
      topicRow({
        id: "t-brand-new",
        title: "Freshly marked",
        createdAt: isoAgo(0),
        anchorMessageId: "m-new",
      }),
    ]);
    refreshTopicIndexForConversation(AGENT_ID, CONVERSATION_ID, storageDir);

    await respondTopicIndex(
      indexCommand({ request_id: "p2", limit: 2, cursor }),
      backend,
      send,
    );
    // The new newest marker sorts before the cursor, so it is page 2's
    // predecessor, not a row page 2 repeats; the cursor row itself is not
    // repeated either.
    expect(entryIds(sent.at(-1))).toEqual(["t-2", "t-old"]);
  });

  test("refuses invalid values with a readable reason and no rows", async () => {
    const storageDir = seededStorage();
    const backend = localBackend(storageDir);
    const { send, sent } = collector();
    const cases: Array<[TopicIndexCommand, string]> = [
      [indexCommand({ limit: 0 }), TOPIC_INDEX_INVALID_LIMIT_TEXT],
      [
        indexCommand({ limit: TOPIC_INDEX_MAX_LIMIT + 1 }),
        TOPIC_INDEX_INVALID_LIMIT_TEXT,
      ],
      [indexCommand({ limit: 2.5 }), TOPIC_INDEX_INVALID_LIMIT_TEXT],
      [indexCommand({ limit: Number.NaN }), TOPIC_INDEX_INVALID_LIMIT_TEXT],
      [indexCommand({ days: 0 }), TOPIC_INDEX_INVALID_DAYS_TEXT],
      [indexCommand({ days: -3 }), TOPIC_INDEX_INVALID_DAYS_TEXT],
      [
        indexCommand({ days: Number.POSITIVE_INFINITY }),
        TOPIC_INDEX_INVALID_DAYS_TEXT,
      ],
      [
        indexCommand({
          keyword: "k".repeat(TOPIC_INDEX_MAX_KEYWORD_CHARS + 1),
        }),
        TOPIC_INDEX_INVALID_KEYWORD_TEXT,
      ],
      [
        indexCommand({ cursor: "not-a-cursor" }),
        TOPIC_INDEX_INVALID_CURSOR_TEXT,
      ],
      [
        indexCommand({
          cursor: Buffer.from("{not json").toString("base64url"),
        }),
        TOPIC_INDEX_INVALID_CURSOR_TEXT,
      ],
      [
        indexCommand({ cursor: Buffer.from('{"v":1}').toString("base64url") }),
        TOPIC_INDEX_INVALID_CURSOR_TEXT,
      ],
    ];
    for (const [command, expected] of cases) {
      await respondTopicIndex(command, backend, send);
      expect(sent.at(-1)).toMatchObject({
        type: "topic_index_response",
        success: false,
        entries: [],
        total: 0,
        has_more: false,
        next_cursor: null,
        error: expected,
      });
    }
  });

  test("accepts the documented boundary values", async () => {
    const storageDir = seededStorage();
    const backend = localBackend(storageDir);
    const { send, sent } = collector();

    await respondTopicIndex(
      indexCommand({ request_id: "boundaries", limit: TOPIC_INDEX_MAX_LIMIT }),
      backend,
      send,
    );
    expect(sent.at(-1)).toMatchObject({ success: true, total: 3 });
    expect((sent.at(-1)?.entries as unknown[]).length).toBeLessThanOrEqual(
      TOPIC_INDEX_DEFAULT_LIMIT,
    );
  });

  test("a non-local backend is refused without touching a topic file", async () => {
    const { send, sent } = collector();
    await respondTopicIndex(
      indexCommand(),
      new FakeHeadlessBackend("agent-headless"),
      send,
    );
    expect(sent.at(-1)).toMatchObject({
      type: "topic_index_response",
      success: false,
      entries: [],
      error: TOPIC_INDEX_LOCAL_BACKEND_REQUIRED_TEXT,
    });
    expect(TOPIC_INDEX_LOCAL_BACKEND_REQUIRED_TEXT).toContain(
      "requires the local backend",
    );
    expect(TOPICS_LOCAL_BACKEND_REQUIRED_TEXT).toContain(
      "topic_list/topic_mark",
    );
  });
});

describe("dispatcher", () => {
  test("claims topic_index, queues the topics task and answers through the socket send", async () => {
    const storageDir = seededStorage();
    __testSetBackend(localBackend(storageDir));
    const sent: Array<Record<string, unknown>> = [];
    const detached: Array<Promise<void>> = [];
    const context = {
      socket: {} as never,
      safeSocketSend: (_socket: unknown, payload: unknown) => {
        sent.push(payload as Record<string, unknown>);
        return true;
      },
      runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
        detached.push(task());
      },
    };

    expect(handleTopicsProtocolCommand(indexCommand(), context)).toBe(true);
    expect(
      handleTopicsProtocolCommand(
        { type: "topic_list", request_id: "r", conversation_id: "c" },
        context,
      ),
    ).toBe(true);
    expect(
      handleTopicsProtocolCommand(
        { type: "message_search", request_id: "r" },
        context,
      ),
    ).toBe(false);

    await Promise.all(detached);
    const responses = sent.filter(
      (frame) => frame.type === "topic_index_response",
    );
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ success: true, agent_id: AGENT_ID });
  });
});
