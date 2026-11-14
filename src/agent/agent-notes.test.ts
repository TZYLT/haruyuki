/**
 * Cross-agent note queue (U-22, channel C).
 *
 * Every case pins one promise the delivery path depends on: one JSON line per
 * note under the harness home, limits that refuse instead of truncating, one
 * delivery per `(fromAgentId, clientMessageId)`, a corrupt line that never takes
 * the rest of the queue down, and per-agent isolation. `HARUYUKI_HOME` is
 * redirected to a fresh temp directory per case so nothing here can touch the
 * operator's real harness home.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AGENT_NOTE_MAX_QUEUE,
  AGENT_NOTE_MAX_TEXT_CHARS,
  type AppendAgentNoteInput,
  appendAgentNote,
  consumeAgentNotes,
  createAgentNoteId,
  getAgentNotesPath,
  listAgentNotes,
} from "@/agent/agent-notes";

const RECIPIENT = "agent-local-recipient";
const SENDER = "agent-local-sender";
const NOW = Date.parse("2026-11-14T10:00:00.000Z");

let homeDir: string;
let previousHaruyukiHome: string | undefined;

beforeEach(async () => {
  previousHaruyukiHome = process.env.HARUYUKI_HOME;
  homeDir = await mkdtemp(join(tmpdir(), "haruyuki-agent-notes-"));
  process.env.HARUYUKI_HOME = homeDir;
});

afterEach(async () => {
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  await rm(homeDir, { recursive: true, force: true });
});

async function readQueueFile(path: string): Promise<string[]> {
  const body = await readFile(path, "utf8");
  return body.split("\n").filter((line) => line.trim().length > 0);
}

function noteInput(
  overrides: Partial<AppendAgentNoteInput> = {},
): AppendAgentNoteInput {
  return {
    toAgentId: RECIPIENT,
    fromAgentId: SENDER,
    hop: 1,
    text: "the migration is done",
    clientMessageId: "client-1",
    now: NOW,
    ...overrides,
  };
}

describe("the queue file", () => {
  test("lives under the harness home, keyed by the recipient agent", () => {
    const path = getAgentNotesPath(RECIPIENT);
    expect(path).toBe(join(homeDir, "notes", "agent", `${RECIPIENT}.jsonl`));
    expect(path).not.toContain(".haruyuki");
  });

  test("sanitizes a recipient id that would otherwise introduce a path segment", async () => {
    const path = getAgentNotesPath("../evil/agent:1");
    expect(dirname(path)).toBe(join(homeDir, "notes", "agent"));
    expect(path.endsWith(".._evil_agent_1.jsonl")).toBe(true);
  });

  test("writes one single-line JSON object per note", async () => {
    const appended = await appendAgentNote(
      noteInput({
        text: "  the migration is done  ",
        fromConversationId: "local-conv-sender",
        id: "note-0a1b2c3d",
      }),
    );
    expect(appended).toEqual({
      ok: true,
      duplicate: false,
      note: {
        version: 1,
        id: "note-0a1b2c3d",
        fromAgentId: SENDER,
        fromConversationId: "local-conv-sender",
        hop: 1,
        text: "the migration is done",
        clientMessageId: "client-1",
        createdAt: NOW,
      },
    });

    const lines = await readQueueFile(getAgentNotesPath(RECIPIENT));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      version: 1,
      id: "note-0a1b2c3d",
      fromAgentId: SENDER,
      hop: 1,
    });
  });

  test("a missing file is an empty queue, and consuming it writes nothing", async () => {
    expect(await listAgentNotes("agent-nobody")).toEqual([]);
    expect(await consumeAgentNotes("agent-nobody")).toEqual([]);
    expect(await listAgentNotes("agent-nobody")).toEqual([]);
  });

  test("skips corrupt lines instead of failing the queue", async () => {
    const path = getAgentNotesPath(RECIPIENT);
    await mkdir(dirname(path), { recursive: true });
    const good = JSON.stringify({
      version: 1,
      id: "note-11111111",
      fromAgentId: SENDER,
      hop: 1,
      text: "still readable",
      clientMessageId: "client-good",
      createdAt: NOW,
    });
    await writeFile(
      path,
      `${good}\nnot json\n{"version":1,"id":"note-22222222"}\n\n${good}\n`,
      "utf8",
    );
    const notes = await listAgentNotes(RECIPIENT);
    expect(notes.map((note) => note.id)).toEqual([
      "note-11111111",
      "note-11111111",
    ]);
  });

  test("two agents keep separate queues", async () => {
    await appendAgentNote(noteInput({ toAgentId: "agent-a", text: "for a" }));
    await appendAgentNote(noteInput({ toAgentId: "agent-b", text: "for b" }));

    const consumedA = await consumeAgentNotes("agent-a");
    expect(consumedA.map((note) => note.text)).toEqual(["for a"]);
    expect((await listAgentNotes("agent-b")).map((note) => note.text)).toEqual([
      "for b",
    ]);
    expect(await listAgentNotes("agent-a")).toEqual([]);
  });
});

describe("limits refuse instead of truncating", () => {
  test("text is measured after trimming and must be 1–2000 characters", async () => {
    expect(await appendAgentNote(noteInput({ text: "   " }))).toMatchObject({
      ok: false,
      error: expect.stringContaining("empty"),
    });

    const atLimit = await appendAgentNote(
      noteInput({
        text: "x".repeat(AGENT_NOTE_MAX_TEXT_CHARS),
        clientMessageId: "client-limit",
      }),
    );
    expect(atLimit.ok).toBe(true);

    const overLimit = await appendAgentNote(
      noteInput({
        text: "x".repeat(AGENT_NOTE_MAX_TEXT_CHARS + 1),
        clientMessageId: "client-over",
      }),
    );
    expect(overLimit.ok).toBe(false);
    expect(overLimit).toMatchObject({
      error: expect.stringContaining(String(AGENT_NOTE_MAX_TEXT_CHARS)),
    });
    // Nothing was added by the refused append.
    expect(await listAgentNotes(RECIPIENT)).toHaveLength(1);
  });

  test("a full queue refuses the append and keeps every pending note", async () => {
    for (let index = 0; index < AGENT_NOTE_MAX_QUEUE; index += 1) {
      const appended = await appendAgentNote(
        noteInput({
          text: `message ${index}`,
          clientMessageId: `client-${index}`,
        }),
      );
      expect(appended.ok).toBe(true);
    }
    const refused = await appendAgentNote(
      noteInput({ text: "one too many", clientMessageId: "client-overflow" }),
    );
    expect(refused.ok).toBe(false);
    expect(refused).toMatchObject({ error: expect.stringContaining("full") });
    expect(await listAgentNotes(RECIPIENT)).toHaveLength(AGENT_NOTE_MAX_QUEUE);
  });

  test("the id generator uses the note-<8hex> shape", () => {
    for (let index = 0; index < 20; index += 1) {
      expect(createAgentNoteId()).toMatch(/^note-[0-9a-f]{8}$/);
    }
  });
});

describe("idempotency", () => {
  test("a repeated (fromAgentId, clientMessageId) is not queued twice", async () => {
    const first = await appendAgentNote(noteInput({ id: "note-aaaaaaaa" }));
    expect(first).toMatchObject({ ok: true, duplicate: false });

    const second = await appendAgentNote(
      noteInput({ id: "note-bbbbbbbb", text: "resent by the model" }),
    );
    expect(second).toMatchObject({
      ok: true,
      duplicate: true,
      note: { id: "note-aaaaaaaa" },
    });
    expect(await listAgentNotes(RECIPIENT)).toHaveLength(1);
    expect(await readQueueFile(getAgentNotesPath(RECIPIENT))).toHaveLength(1);
  });

  test("the same clientMessageId from another agent is a different message", async () => {
    await appendAgentNote(noteInput({ text: "from sender" }));
    const other = await appendAgentNote(
      noteInput({ fromAgentId: "agent-local-other", text: "from other" }),
    );
    expect(other).toMatchObject({ ok: true, duplicate: false });
    expect(await listAgentNotes(RECIPIENT)).toHaveLength(2);
  });

  test("a duplicate still answers success when the queue has since filled up", async () => {
    for (let index = 0; index < AGENT_NOTE_MAX_QUEUE; index += 1) {
      await appendAgentNote(
        noteInput({
          text: `message ${index}`,
          clientMessageId: `key-${index}`,
        }),
      );
    }
    const duplicate = await appendAgentNote(
      noteInput({ text: "message 0", clientMessageId: "key-0" }),
    );
    expect(duplicate).toMatchObject({ ok: true, duplicate: true });
  });
});

describe("consuming", () => {
  test("returns every pending note oldest first and empties the queue", async () => {
    const ids = ["note-00000001", "note-00000002", "note-00000003"];
    for (const [index, id] of ids.entries()) {
      await appendAgentNote(
        noteInput({
          text: `message ${index}`,
          clientMessageId: `key-${index}`,
          id,
        }),
      );
    }

    const consumed = await consumeAgentNotes(RECIPIENT);
    expect(consumed.map((note) => note.id)).toEqual(ids);
    expect(consumed.map((note) => note.text)).toEqual([
      "message 0",
      "message 1",
      "message 2",
    ]);
    expect(await listAgentNotes(RECIPIENT)).toEqual([]);
    expect(await readQueueFile(getAgentNotesPath(RECIPIENT))).toEqual([]);

    // A second consume has nothing left to deliver.
    expect(await consumeAgentNotes(RECIPIENT)).toEqual([]);
  });
});
