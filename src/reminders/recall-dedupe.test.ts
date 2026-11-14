import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
  LOCAL_TRANSCRIPT_PROVIDER_STACK,
  LOCAL_TRANSCRIPT_SCHEMA_VERSION,
} from "@/backend/local/local-transcript";
import {
  loadRecallCorpus,
  rebuildConversationIndex,
} from "@/backend/local/recall-index";
import {
  dedupeRecallCandidates,
  dedupeRecallRecords,
  normalizeRecallDedupeText,
  recallDedupeContentKey,
} from "@/reminders/recall-dedupe";
import { fuseRecallCandidates } from "@/reminders/recall-fusion";
import type { RecallCandidate } from "@/reminders/recall-port";

/**
 * D23-O2: a visible fork clones its parent's messages with the parent's role,
 * timestamp and text but new message ids. These tests pin the two properties that
 * make the clones injectable once — the key `(role, timestamp, text)` and the
 * retention rule (this turn's conversation, else the first copy seen) — at both
 * layers that own a corpus, plus the `loadRecallCorpus` regression that a hidden
 * fork never reaches the pool at all.
 */

const AGENT_ID = "agent-dedupe";

const ENVIRONMENT_ROOT = mkdtempSync(join(tmpdir(), "haru-recall-dedupe-"));
let previousHome: string | undefined;
let previousBackend: string | undefined;

beforeAll(() => {
  previousHome = process.env.HARUYUKI_HOME;
  previousBackend = process.env.LETTA_LOCAL_BACKEND_DIR;
  process.env.HARUYUKI_HOME = join(ENVIRONMENT_ROOT, "home");
  process.env.LETTA_LOCAL_BACKEND_DIR = join(ENVIRONMENT_ROOT, "local-backend");
  mkdirSync(process.env.HARUYUKI_HOME, { recursive: true });
  mkdirSync(process.env.LETTA_LOCAL_BACKEND_DIR, { recursive: true });
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHome;
  if (previousBackend === undefined) delete process.env.LETTA_LOCAL_BACKEND_DIR;
  else process.env.LETTA_LOCAL_BACKEND_DIR = previousBackend;
  rmSync(ENVIRONMENT_ROOT, { recursive: true, force: true });
});

type RecordFixture = {
  messageId: string;
  conversationId: string;
  role: "user" | "assistant";
  timestamp: string;
  normalizedText: string;
};

function record(input: {
  messageId: string;
  conversationId: string;
  text: string;
  role?: "user" | "assistant";
  timestamp?: string;
}): RecordFixture {
  return {
    messageId: input.messageId,
    conversationId: input.conversationId,
    role: input.role ?? "user",
    timestamp: input.timestamp ?? "2026-01-01T00:00:01.000Z",
    normalizedText: input.text,
  };
}

function candidate(input: {
  fingerprint: string;
  conversationId?: string;
  conversationKey?: string;
  text: string;
  score?: number;
  role?: "user" | "assistant";
  timestamp?: string;
  source?: RecallCandidate["source"];
}): RecallCandidate {
  const source = input.source ?? "transcript";
  return {
    source,
    fingerprint: input.fingerprint,
    file: input.conversationKey ?? "conversation-1",
    ...(input.conversationKey === undefined
      ? {}
      : { conversationKey: input.conversationKey }),
    ...(input.conversationId === undefined
      ? {}
      : { conversationId: input.conversationId }),
    ...(input.role === undefined ? {} : { role: input.role }),
    ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
    text: input.text,
    score: input.score ?? 1,
  };
}

const CLONE_TEXT = "讨论一下召回去重怎么按键合并";
const CLONE_TIMESTAMP = "2026-02-01T09:00:00.000Z";

describe("the dedupe key", () => {
  test("is the same for a clone re-serialized with different whitespace", () => {
    expect(normalizeRecallDedupeText("  记忆库\n索引  ")).toBe("记忆库 索引");
    expect(
      recallDedupeContentKey({
        role: "user",
        timestamp: "t",
        text: "记忆库\n索引",
      }),
    ).toBe(
      recallDedupeContentKey({
        role: "user",
        timestamp: "t",
        text: "记忆库 索引",
      }),
    );
  });

  test("changes with the role, the timestamp or the text", () => {
    const base = { role: "user", timestamp: "t", text: "同一句话" };
    const key = recallDedupeContentKey(base);
    expect(recallDedupeContentKey({ ...base, role: "assistant" })).not.toBe(
      key,
    );
    expect(recallDedupeContentKey({ ...base, timestamp: "t2" })).not.toBe(key);
    expect(recallDedupeContentKey({ ...base, text: "另一句话" })).not.toBe(key);
  });
});

describe("corpus record dedupe", () => {
  test("keeps the current conversation's copy of a cloned message", () => {
    const deduped = dedupeRecallRecords(
      [
        record({
          messageId: "p-1",
          conversationId: "conv-parent",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
        record({
          messageId: "f-1",
          conversationId: "conv-fork",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
        record({
          messageId: "p-2",
          conversationId: "conv-parent",
          text: "父会话独有的另一条消息",
          timestamp: "2026-02-01T09:00:02.000Z",
        }),
      ],
      "conv-fork",
    );

    // One survivor for the clone, and it takes the group's first position, so a
    // dedupe never reorders the corpus it was handed.
    expect(deduped.map((entry) => entry.messageId)).toEqual(["f-1", "p-2"]);
  });

  test("keeps the first copy when the current conversation is not a hit", () => {
    const deduped = dedupeRecallRecords(
      [
        record({
          messageId: "p-1",
          conversationId: "conv-parent",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
        record({
          messageId: "f-1",
          conversationId: "conv-fork",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
      ],
      "conv-unrelated",
    );

    expect(deduped.map((entry) => entry.messageId)).toEqual(["p-1"]);
  });

  test("a missing current conversation is the same as not being among the hits", () => {
    const records = [
      record({
        messageId: "p-1",
        conversationId: "conv-parent",
        text: CLONE_TEXT,
        timestamp: CLONE_TIMESTAMP,
      }),
      record({
        messageId: "f-1",
        conversationId: "conv-fork",
        text: CLONE_TEXT,
        timestamp: CLONE_TIMESTAMP,
      }),
    ];

    expect(
      dedupeRecallRecords(records).map((entry) => entry.messageId),
    ).toEqual(["p-1"]);
  });

  test("does not merge the same text at a different timestamp", () => {
    const deduped = dedupeRecallRecords(
      [
        record({
          messageId: "p-1",
          conversationId: "conv-parent",
          text: CLONE_TEXT,
          timestamp: "2026-02-01T09:00:00.000Z",
        }),
        record({
          messageId: "f-1",
          conversationId: "conv-fork",
          text: CLONE_TEXT,
          timestamp: "2026-02-01T10:30:00.000Z",
        }),
      ],
      "conv-fork",
    );

    // A repetition is not a clone: the user said the same thing twice.
    expect(deduped.map((entry) => entry.messageId)).toEqual(["p-1", "f-1"]);
  });

  test("does not merge the same role and timestamp with different text", () => {
    const deduped = dedupeRecallRecords(
      [
        record({
          messageId: "p-1",
          conversationId: "conv-parent",
          text: "同一个时间戳的第一句话",
        }),
        record({
          messageId: "f-1",
          conversationId: "conv-fork",
          text: "同一个时间戳的第二句话",
        }),
      ],
      "conv-fork",
    );

    expect(deduped.map((entry) => entry.messageId)).toEqual(["p-1", "f-1"]);
  });

  test("does not merge two identical records from the same conversation", () => {
    const deduped = dedupeRecallRecords(
      [
        record({
          messageId: "p-1",
          conversationId: "conv-parent",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
        record({
          messageId: "p-2",
          conversationId: "conv-parent",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
      ],
      "conv-parent",
    );

    // Within one conversation the key colliding is a repetition or a double
    // ingest; hiding either would drop a real transcript row.
    expect(deduped.map((entry) => entry.messageId)).toEqual(["p-1", "p-2"]);
  });

  test("leaves a corpus without clones untouched and in order", () => {
    const records = [
      record({ messageId: "a", conversationId: "conv-a", text: "第一条" }),
      record({ messageId: "b", conversationId: "conv-b", text: "第二条" }),
      record({ messageId: "c", conversationId: "conv-a", text: "第三条" }),
    ];

    expect(dedupeRecallRecords(records, "conv-a")).toEqual(records);
  });
});

describe("candidate dedupe", () => {
  test("collapses two fingerprints for one passage and prefers this turn's conversation", () => {
    const deduped = dedupeRecallCandidates(
      [
        candidate({
          fingerprint: "transcript:parent:p-1",
          conversationId: "conv-parent",
          conversationKey: "parent",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
        candidate({
          fingerprint: "transcript:fork:f-1",
          conversationId: "conv-fork",
          conversationKey: "fork",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
      ],
      "conv-fork",
    );

    expect(deduped.map((entry) => entry.fingerprint)).toEqual([
      "transcript:fork:f-1",
    ]);
  });

  test("distinguishes candidates by role as well as by text", () => {
    const deduped = dedupeRecallCandidates(
      [
        candidate({
          fingerprint: "transcript:a:1",
          conversationId: "conv-a",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
          role: "user",
        }),
        candidate({
          fingerprint: "transcript:b:2",
          conversationId: "conv-b",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
          role: "assistant",
        }),
      ],
      "conv-b",
    );

    expect(deduped.map((entry) => entry.fingerprint)).toEqual([
      "transcript:a:1",
      "transcript:b:2",
    ]);
  });

  test("leaves memory candidates alone", () => {
    const deduped = dedupeRecallCandidates(
      [
        candidate({
          fingerprint: "memory:notes/a.md",
          source: "memory",
          text: CLONE_TEXT,
        }),
        candidate({
          fingerprint: "transcript:parent:p-1",
          conversationId: "conv-parent",
          conversationKey: "parent",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
        candidate({
          fingerprint: "transcript:fork:f-1",
          conversationId: "conv-fork",
          conversationKey: "fork",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
        }),
        candidate({
          fingerprint: "memory:notes/b.md",
          source: "memory",
          text: CLONE_TEXT,
        }),
      ],
      "conv-fork",
    );

    expect(deduped.map((entry) => entry.fingerprint)).toEqual([
      "memory:notes/a.md",
      "transcript:fork:f-1",
      "memory:notes/b.md",
    ]);
  });
});

describe("fused candidate dedupe", () => {
  test("the arms' two fingerprints for one clone become one entry", () => {
    const fused = fuseRecallCandidates(
      {
        lexical: [
          candidate({
            fingerprint: "transcript:parent:p-1",
            conversationId: "conv-parent",
            conversationKey: "parent",
            text: CLONE_TEXT,
            timestamp: CLONE_TIMESTAMP,
            score: 9,
          }),
        ],
        vector: [
          candidate({
            fingerprint: "transcript:fork:f-1",
            conversationId: "conv-fork",
            conversationKey: "fork",
            text: CLONE_TEXT,
            timestamp: CLONE_TIMESTAMP,
            score: 0.91,
          }),
        ],
      },
      { currentConversationId: "conv-fork" },
    );

    // The fork's copy is what the turn runs in, even though the parent's copy
    // came from the arm fusion lists first.
    expect(fused.candidates.map((entry) => entry.fingerprint)).toEqual([
      "transcript:fork:f-1",
    ]);
  });

  test("without a current conversation the first fused copy survives", () => {
    const fused = fuseRecallCandidates({
      lexical: [
        candidate({
          fingerprint: "transcript:parent:p-1",
          conversationKey: "parent",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
          score: 9,
        }),
        candidate({
          fingerprint: "transcript:fork:f-1",
          conversationKey: "fork",
          text: CLONE_TEXT,
          timestamp: CLONE_TIMESTAMP,
          score: 3,
        }),
      ],
      vector: [],
    });

    // Both copies sit in one arm, so the fused order is the score order and the
    // parent's copy is the one encountered first.
    expect(fused.candidates.length).toBe(1);
    expect(fused.candidates[0]?.conversationKey).toBe("parent");
  });

  test("does not merge memory entries that share a text", () => {
    const fused = fuseRecallCandidates({
      lexical: [
        candidate({
          fingerprint: "memory:notes/a.md",
          source: "memory",
          text: CLONE_TEXT,
          score: 8,
        }),
      ],
      vector: [
        candidate({
          fingerprint: "memory:notes/b.md",
          source: "memory",
          text: CLONE_TEXT,
          score: 0.9,
        }),
      ],
    });

    expect(fused.candidates.map((entry) => entry.fingerprint)).toEqual([
      "memory:notes/a.md",
      "memory:notes/b.md",
    ]);
  });
});

function modernManifest(): unknown {
  return {
    schema_version: LOCAL_TRANSCRIPT_SCHEMA_VERSION,
    message_format: LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
    provider_stack: LOCAL_TRANSCRIPT_PROVIDER_STACK,
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

function messageRow(input: {
  id: string;
  text: string;
  timestamp: string;
  role?: string;
}): unknown {
  return {
    type: "message",
    id: `row-${input.id}`,
    parentId: null,
    timestamp: input.timestamp,
    message: {
      id: input.id,
      role: input.role ?? "user",
      content: [{ type: "text", text: input.text }],
    },
  };
}

async function writeConversation(input: {
  storageDir: string;
  directory: string;
  conversationId: string;
  hidden?: boolean;
  rows: unknown[];
}): Promise<void> {
  const conversationDir = join(
    input.storageDir,
    "conversations",
    input.directory,
  );
  await mkdir(conversationDir, { recursive: true });
  await writeFile(
    join(conversationDir, "conversation.json"),
    `${JSON.stringify({
      id: input.conversationId,
      agent_id: AGENT_ID,
      ...(input.hidden === true ? { hidden: true } : {}),
    })}\n`,
  );
  await writeFile(
    join(conversationDir, "manifest.json"),
    `${JSON.stringify(modernManifest())}\n`,
  );
  await writeFile(
    join(conversationDir, "messages.jsonl"),
    `${input.rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  rebuildConversationIndex({
    conversationDir,
    identity: {
      conversationKey: input.directory,
      conversationId: input.conversationId,
      agentId: AGENT_ID,
    },
  });
}

async function withStorage(
  run: (storageDir: string) => Promise<void>,
): Promise<void> {
  const storageDir = await mkdtemp(join(tmpdir(), "recall-dedupe-store-"));
  try {
    await run(storageDir);
  } finally {
    await rm(storageDir, { recursive: true, force: true });
  }
}

describe("loadRecallCorpus", () => {
  test("drops a visible fork's clone of the parent's message", async () => {
    await withStorage(async (storageDir) => {
      await writeConversation({
        storageDir,
        directory: "parent",
        conversationId: "conv-parent",
        rows: [
          messageRow({
            id: "p-1",
            text: CLONE_TEXT,
            timestamp: CLONE_TIMESTAMP,
          }),
        ],
      });
      await writeConversation({
        storageDir,
        directory: "fork",
        conversationId: "conv-fork",
        rows: [
          messageRow({
            id: "f-1",
            text: CLONE_TEXT,
            timestamp: CLONE_TIMESTAMP,
          }),
        ],
      });

      const corpus = loadRecallCorpus(storageDir, {
        agentId: AGENT_ID,
        currentConversationId: "conv-fork",
      });

      expect(corpus.records.length).toBe(1);
      expect(corpus.records[0]?.messageId).toBe("f-1");
      expect(corpus.records[0]?.conversationId).toBe("conv-fork");
    });
  });

  test("a hidden fork never reaches the pool", async () => {
    await withStorage(async (storageDir) => {
      await writeConversation({
        storageDir,
        directory: "parent",
        conversationId: "conv-parent",
        rows: [
          messageRow({
            id: "p-1",
            text: CLONE_TEXT,
            timestamp: CLONE_TIMESTAMP,
          }),
        ],
      });
      await writeConversation({
        storageDir,
        directory: "fork",
        conversationId: "conv-fork",
        hidden: true,
        rows: [
          messageRow({
            id: "f-1",
            text: CLONE_TEXT,
            timestamp: CLONE_TIMESTAMP,
          }),
        ],
      });

      const corpus = loadRecallCorpus(storageDir, {
        agentId: AGENT_ID,
        currentConversationId: "conv-fork",
      });

      // Regression guard for the dedupe: the hidden fork is excluded before the
      // corpus is built, so the parent's copy is all there is to keep.
      expect(corpus.records.length).toBe(1);
      expect(corpus.records[0]?.messageId).toBe("p-1");
      expect(corpus.records[0]?.conversationId).toBe("conv-parent");
    });
  });

  test("keeps distinct messages from both conversations", async () => {
    await withStorage(async (storageDir) => {
      await writeConversation({
        storageDir,
        directory: "parent",
        conversationId: "conv-parent",
        rows: [
          messageRow({
            id: "p-1",
            text: "父会话独有的消息内容",
            timestamp: "2026-02-01T09:00:00.000Z",
          }),
        ],
      });
      await writeConversation({
        storageDir,
        directory: "fork",
        conversationId: "conv-fork",
        rows: [
          messageRow({
            id: "f-1",
            text: "分叉里新说的话",
            timestamp: "2026-02-01T09:00:01.000Z",
          }),
        ],
      });

      const corpus = loadRecallCorpus(storageDir, {
        agentId: AGENT_ID,
        currentConversationId: "conv-fork",
      });

      expect(corpus.records.map((entry) => entry.messageId).sort()).toEqual([
        "f-1",
        "p-1",
      ]);
    });
  });
});
