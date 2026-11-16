/**
 * Shared notes-store contract (the storage half of the note queues).
 *
 * The one promise these cases exist for is the rewrite policy C-07 settled: a
 * rewrite publishes through a temp file + rename, and when that rename cannot
 * complete the failure is thrown to the caller rather than degraded into an
 * in-place write of the live queue. The in-place write is what truncates a
 * queue when the process dies mid-write, so losing it is the point of the case.
 * `HARUYUKI_HOME` is redirected to a fresh temp directory per case.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  appendNoteLine,
  notesPath,
  readNoteLines,
  rewriteNoteLines,
} from "@/agent/notes-store";
import * as renameHelper from "@/utils/rename-sync-with-retry";

let homeDir: string;
let previousHaruyukiHome: string | undefined;

beforeEach(async () => {
  previousHaruyukiHome = process.env.HARUYUKI_HOME;
  homeDir = await mkdtemp(join(tmpdir(), "haruyuki-notes-store-"));
  process.env.HARUYUKI_HOME = homeDir;
});

afterEach(async () => {
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  await rm(homeDir, { recursive: true, force: true });
});

/** A rename failure that is not retryable, so it surfaces on the first try. */
function crossDeviceError(): NodeJS.ErrnoException {
  return Object.assign(new Error("EXDEV: cross-device link not permitted"), {
    code: "EXDEV",
  });
}

describe("rewriteNoteLines", () => {
  test("replaces the queue and leaves the temp file behind only transiently", async () => {
    const path = notesPath("agent", "agent-rewrite");
    await appendNoteLine(path, { id: "note-1" });
    await rewriteNoteLines(path, [{ id: "note-2" }]);

    expect(await readFile(path, "utf8")).toBe('{"id":"note-2"}\n');
    const siblings = await readdir(dirname(path));
    expect(siblings).toEqual(["agent-rewrite.jsonl"]);
  });

  test("an empty rewrite truncates the queue", async () => {
    const path = notesPath("agent", "agent-empty");
    await appendNoteLine(path, { id: "note-1" });
    await rewriteNoteLines(path, []);
    expect(await readFile(path, "utf8")).toBe("");
    expect((await readNoteLines(path)).records).toEqual([]);
  });

  test("a failed rename rejects instead of overwriting the live queue", async () => {
    const path = notesPath("agent", "agent-locked");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '{"id":"note-lived"}\n', "utf8");

    const spy = spyOn(renameHelper, "renameAsyncWithRetry").mockImplementation(
      async () => {
        throw crossDeviceError();
      },
    );
    try {
      // The old fallback swallowed this and rewrote `path` in place; the queue
      // then held a full replacement even though the publish never happened.
      await expect(
        rewriteNoteLines(path, [{ id: "note-replacement" }]),
      ).rejects.toThrow(/cross-device/);
      expect(await readFile(path, "utf8")).toBe('{"id":"note-lived"}\n');
    } finally {
      spy.mockRestore();
    }
  });
});

describe("appendNoteLine", () => {
  test("appends one JSON line per record without a rewrite", async () => {
    const path = notesPath("dream", "agent-append");
    await appendNoteLine(path, { id: "note-1" });
    await appendNoteLine(path, { id: "note-2" });
    expect(await readFile(path, "utf8")).toBe(
      '{"id":"note-1"}\n{"id":"note-2"}\n',
    );
  });
});

describe("readNoteLines", () => {
  test("a missing file is an empty, non-existent queue", async () => {
    const result = await readNoteLines(notesPath("agent", "agent-missing"));
    expect(result).toEqual({ records: [], damaged: 0, existed: false });
  });

  test("corrupt lines are counted and skipped, not repaired", async () => {
    const path = notesPath("agent", "agent-corrupt");
    await appendNoteLine(path, { id: "note-ok" });
    await writeFile(path, `${await readFile(path, "utf8")}not json\n`, "utf8");
    const result = await readNoteLines(path);
    expect(result.records).toEqual([{ id: "note-ok" }]);
    expect(result.damaged).toBe(1);
    expect(result.existed).toBe(true);
  });
});

describe("notesPath", () => {
  test("keeps the dream queue on its historical path", () => {
    expect(notesPath("dream", "agent-x")).toBe(
      join(homeDir, "dream", "notes", "agent-x.jsonl"),
    );
  });

  test("gives the cross-agent queue the generic kind path", () => {
    expect(notesPath("agent", "agent-x")).toBe(
      join(homeDir, "notes", "agent", "agent-x.jsonl"),
    );
  });

  test("sanitizes an id that would escape the notes directory", () => {
    expect(notesPath("agent", "../evil")).toBe(
      join(homeDir, "notes", "agent", ".._evil.jsonl"),
    );
    expect(notesPath("agent", "")).toBe(
      join(homeDir, "notes", "agent", "unknown-agent.jsonl"),
    );
  });
});
