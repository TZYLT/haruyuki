/**
 * P-07 lookup-page regression (RV-D).
 *
 * `resolveTopicConversationAccess` narrows with `summary_search`, a substring
 * match over ids and summaries returned newest-first. A page that is too small
 * pushes an old-but-real id behind it, and reporting that as `missing` would be
 * a false `not_found`. These cases pin the two outcomes the gate must
 * distinguish: a real id is found past the old page size, and a page that is
 * still full is `unavailable`, never `missing`.
 *
 * Kept next to `topics.test.ts` rather than inside it because that file is at
 * 990 of the 1,000-line ceiling.
 */
import { afterEach, describe, expect, test } from "bun:test";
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
import { LocalBackend } from "@/backend/local/local-backend";
import {
  resolveTopicConversationAccess,
  respondTopicList,
  respondTopicMark,
  TOPIC_CONVERSATION_LOOKUP_LIMIT,
  TOPIC_CONVERSATION_NOT_FOUND_TEXT,
} from "./topics";

type Row = { id: string; summary?: string; agent_id?: string };

/** A backend that answers the gate's listing the way the local store does. */
function pagingBackend(
  rows: Row[],
): Pick<Backend, "listConversations" | "retrieveAgent"> {
  return {
    listConversations: async (body: Record<string, unknown>) => {
      const search =
        typeof body.summary_search === "string"
          ? body.summary_search.toLowerCase()
          : "";
      const matched = rows.filter(
        (row) =>
          row.id.toLowerCase().includes(search) ||
          (row.summary?.toLowerCase().includes(search) ?? false),
      );
      const limit = typeof body.limit === "number" ? body.limit : 20;
      return matched.slice(0, limit);
    },
    retrieveAgent: async () => ({}),
  } as unknown as Pick<Backend, "listConversations" | "retrieveAgent">;
}

describe("topic lookup page", () => {
  test("finds an existing id past the old 100-row page", async () => {
    const target: Row = { id: "local-conv-1", agent_id: "agent-1" };
    // Newest-first: 120 younger conversations whose summaries mention the id,
    // so the substring filter returns 121 rows with the target last.
    const rows: Row[] = [
      ...Array.from({ length: 120 }, (_, index) => ({
        id: `local-conv-${index + 2}`,
        summary: "see local-conv-1",
        agent_id: "agent-1",
      })),
      target,
    ];

    const access = await resolveTopicConversationAccess(
      pagingBackend(rows),
      target.id,
      "agent-1",
    );

    expect(access).toEqual({
      status: "found",
      hidden: false,
      agentId: "agent-1",
      agentIdSource: "owner",
    });
  });

  test("a full page without the exact id is unavailable, not missing", async () => {
    // Every row matches the substring, none *is* the id: a full page cannot
    // prove the id does not exist.
    const rows: Row[] = Array.from(
      { length: TOPIC_CONVERSATION_LOOKUP_LIMIT },
      (_, index) => ({ id: `local-conv-1-${index}`, agent_id: "agent-1" }),
    );

    const access = await resolveTopicConversationAccess(
      pagingBackend(rows),
      "local-conv-1",
      "agent-1",
    );

    expect(access.status).toBe("unavailable");
    expect(access.status).not.toBe("missing");
  });
});

// ---------------------------------------------------------------------------
// Owner pairing (RV-D-2 / task-10)
//
// `resolveTopicConversationAccess` used to return `command.agent_id ??
// row.agent_id`, so a client could pair conversation A with agent B. The gate
// now refuses a mismatched pair and never lets the command override the owner.
// These cases assert the refusal through the real handlers and, more
// importantly, the side effects: the owner's transcript must not gain a marker
// and no conversation directory may appear.
// ---------------------------------------------------------------------------

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let fixtureDir: string | undefined;

afterEach(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  fixtureDir = undefined;
  if (previousHaruyukiHome === undefined) {
    delete process.env.HARUYUKI_HOME;
  } else {
    process.env.HARUYUKI_HOME = previousHaruyukiHome;
  }
});

function conversationDirectories(storageDir: string): string[] {
  return readdirSync(join(storageDir, "conversations")).sort();
}

function ownerTranscriptPath(
  storageDir: string,
  conversationId: string,
): string {
  return join(
    storageDir,
    "conversations",
    Buffer.from(`conversation:${conversationId}`).toString("base64url"),
    "messages.jsonl",
  );
}

function transcriptBytes(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

function topicRowCount(path: string): number {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.includes('"type":"topic"')).length;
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

async function pairingFixture(): Promise<{
  backend: LocalBackend;
  ownerId: string;
  otherId: string;
  conversationId: string;
  storageDir: string;
}> {
  fixtureDir = mkdtempSync(join(tmpdir(), "topic-pairing-"));
  const storageDir = fixtureDir;
  process.env.HARUYUKI_HOME = storageDir;
  const backend = new LocalBackend({
    storageDir,
    memfsEnabled: false,
    executionMode: "deterministic",
  });
  const owner = await backend.createAgent({ name: "Owner" } as never);
  const other = await backend.createAgent({ name: "Other" } as never);
  const conversation = await backend.createConversation({
    agent_id: owner.id,
  } as never);
  for await (const _chunk of await backend.createConversationMessageStream(
    conversation.id,
    {
      agent_id: owner.id,
      messages: [{ role: "user", content: "owner context" }],
    } as never,
  )) {
    // drain
  }
  return {
    backend,
    ownerId: owner.id,
    otherId: other.id,
    conversationId: conversation.id,
    storageDir,
  };
}

describe("topic owner pairing", () => {
  test("the gate never lets the command override the row owner", async () => {
    const f = await pairingFixture();

    expect(
      await resolveTopicConversationAccess(f.backend, f.conversationId),
    ).toEqual({
      status: "found",
      hidden: false,
      agentId: f.ownerId,
      agentIdSource: "owner",
    });
    expect(
      await resolveTopicConversationAccess(
        f.backend,
        f.conversationId,
        f.otherId,
      ),
    ).toEqual({ status: "missing" });

    const agentFree = await f.backend.createEphemeralConversation({
      model: "openai/gpt-5.6-luna",
      system: "agent-free",
      is_subagent: true,
    } as never);
    const executionAgentId = `agent-free:${agentFree.id}`;
    // The row exposes the execution agent it is scoped by, so naming it pairs
    // like any other owner and naming a different agent is a plain miss.
    expect(
      await resolveTopicConversationAccess(f.backend, agentFree.id, f.otherId),
    ).toEqual({ status: "missing" });
    expect(
      await resolveTopicConversationAccess(
        f.backend,
        agentFree.id,
        executionAgentId,
      ),
    ).toMatchObject({
      status: "found",
      agentId: executionAgentId,
      agentIdSource: "owner",
    });
    expect(
      await resolveTopicConversationAccess(f.backend, agentFree.id),
    ).toMatchObject({
      status: "found",
      agentId: executionAgentId,
      agentIdSource: "owner",
    });
  });

  test("topic_list refuses another agent's id and creates nothing", async () => {
    const f = await pairingFixture();
    const transcript = ownerTranscriptPath(f.storageDir, f.conversationId);
    const directoriesBefore = conversationDirectories(f.storageDir);
    const bytesBefore = transcriptBytes(transcript);
    const { send, sent } = collector();

    await respondTopicList(
      {
        type: "topic_list",
        request_id: "pair-list",
        conversation_id: f.conversationId,
        agent_id: f.otherId,
      },
      f.backend,
      send,
    );

    expect(sent.at(-1)).toMatchObject({
      success: false,
      markers: [],
      blocks: [],
      error: TOPIC_CONVERSATION_NOT_FOUND_TEXT,
    });
    // The side effect is the assertion: the owner's directory set and
    // transcript bytes are exactly what they were before the command.
    expect(conversationDirectories(f.storageDir)).toEqual(directoriesBefore);
    expect(transcriptBytes(transcript)).toBe(bytesBefore);
  });

  test("topic_mark refuses another agent's id and leaves the transcript alone", async () => {
    const f = await pairingFixture();
    const transcript = ownerTranscriptPath(f.storageDir, f.conversationId);
    const directoriesBefore = conversationDirectories(f.storageDir);
    const bytesBefore = transcriptBytes(transcript);
    expect(topicRowCount(transcript)).toBe(0);
    const { send, sent } = collector();

    await respondTopicMark(
      {
        type: "topic_mark",
        request_id: "pair-mark",
        conversation_id: f.conversationId,
        agent_id: f.otherId,
        title: "Wrong scope",
      },
      f.backend,
      send,
    );

    expect(sent.at(-1)).toMatchObject({
      success: false,
      marker_id: null,
      anchor_message_id: null,
      error: TOPIC_CONVERSATION_NOT_FOUND_TEXT,
    });
    expect(conversationDirectories(f.storageDir)).toEqual(directoriesBefore);
    expect(transcriptBytes(transcript)).toBe(bytesBefore);
    expect(topicRowCount(transcript)).toBe(0);
  });

  test("an agent-free conversation pairs with its execution agent", async () => {
    const f = await pairingFixture();
    const agentFree = await f.backend.createEphemeralConversation({
      model: "openai/gpt-5.6-luna",
      system: "agent-free",
      is_subagent: true,
    } as never);
    const executionAgentId = `agent-free:${agentFree.id}`;
    const directoriesBefore = conversationDirectories(f.storageDir);
    const { send, sent } = collector();

    await respondTopicList(
      {
        type: "topic_list",
        request_id: "pair-free-named",
        conversation_id: agentFree.id,
        agent_id: f.otherId,
      },
      f.backend,
      send,
    );
    expect(sent.at(-1)).toMatchObject({
      success: false,
      error: TOPIC_CONVERSATION_NOT_FOUND_TEXT,
    });

    await respondTopicList(
      {
        type: "topic_list",
        request_id: "pair-free-exec",
        conversation_id: agentFree.id,
        agent_id: executionAgentId,
      },
      f.backend,
      send,
    );
    expect(sent.at(-1)).toMatchObject({
      success: true,
      conversation_id: agentFree.id,
    });

    await respondTopicList(
      {
        type: "topic_list",
        request_id: "pair-free-anon",
        conversation_id: agentFree.id,
      },
      f.backend,
      send,
    );
    expect(sent.at(-1)).toMatchObject({
      success: true,
      conversation_id: agentFree.id,
    });
    expect(conversationDirectories(f.storageDir)).toEqual(directoriesBefore);
  });
});
