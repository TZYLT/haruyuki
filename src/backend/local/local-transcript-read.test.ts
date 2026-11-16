import { afterEach, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
  readLocalTranscriptTailWindow,
} from "@/backend/local/local-transcript";
import {
  forEachJsonlRow,
  JSONL_READ_CHUNK_BYTES,
  LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
  localTranscriptTailByteBudget,
  readJsonlFile,
  readJsonlFileTolerant,
} from "@/backend/local/local-transcript-read";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "local-transcript-read-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeJsonl(lines: readonly string[]): Promise<string> {
  const directory = await createTemporaryDirectory();
  const path = join(directory, "messages.jsonl");
  await writeFile(path, lines.flatMap((line) => [line, "\n"]).join(""));
  return path;
}

/** The directory a `writeJsonl` file sits in, for the window's error context. */
function directoryOf(path: string): string {
  return join(path, "..");
}

/** A transcript row as `localTranscriptRowsResult` reads it. */
function messageRow(index: number, text: string): string {
  return JSON.stringify({
    type: "message",
    id: `ent-${index}`,
    parentId: index > 0 ? `ent-${index - 1}` : null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      id: `msg-${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text }],
      timestamp: 0,
    },
  });
}

describe("readJsonlFile", () => {
  test("joins a row that straddles the chunk boundary without splitting multibyte text", async () => {
    const prefix = '{"text":"';
    const suffix = '"}';
    // The emoji starts one byte before the chunk boundary, so its four bytes are
    // cut in half by the read: the joined row must still decode to one character.
    const text = `${"x".repeat(JSONL_READ_CHUNK_BYTES - prefix.length - 1)}😀`;
    const path = await writeJsonl([
      `${prefix}${text}${suffix}`,
      JSON.stringify({ text: "next" }),
    ]);

    expect(readJsonlFile<{ text: string }>(path)).toEqual([
      { text },
      { text: "next" },
    ]);
  });

  test("parses CRLF line endings", async () => {
    const directory = await createTemporaryDirectory();
    const path = join(directory, "crlf.jsonl");
    await writeFile(path, '{"value":1}\r\n{"value":2}\r\n');

    expect(readJsonlFile<{ value: number }>(path)).toEqual([
      { value: 1 },
      { value: 2 },
    ]);
    expect(readJsonlFileTolerant<{ value: number }>(path)).toEqual([
      { value: 1 },
      { value: 2 },
    ]);
  });

  test("skips blank lines and parses a final row without a trailing newline", async () => {
    const directory = await createTemporaryDirectory();
    const path = join(directory, "blank.jsonl");
    await writeFile(path, '{"value":1}\n\n  \n{"value":2}\n{"value":3}');

    expect(readJsonlFile<{ value: number }>(path)).toEqual([
      { value: 1 },
      { value: 2 },
      { value: 3 },
    ]);
    expect(readJsonlFileTolerant<{ value: number }>(path)).toHaveLength(3);
  });

  test("reads a single row larger than one chunk", async () => {
    const text = "y".repeat(JSONL_READ_CHUNK_BYTES * 3 + 17);
    const path = await writeJsonl([
      JSON.stringify({ text }),
      JSON.stringify({ text: "after" }),
    ]);

    const rows = readJsonlFile<{ text: string }>(path);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.text).toBe(text);
    expect(rows[1]?.text).toBe("after");
  });

  test("reads 200k rows", async () => {
    const rowCount = 200_000;
    const lines: string[] = [];
    for (let index = 0; index < rowCount; index += 1) {
      lines.push(`{"i":${index}}`);
    }
    const path = await writeJsonl(lines);

    const rows = readJsonlFile<{ i: number }>(path);
    expect(rows).toHaveLength(rowCount);
    expect(rows[rowCount - 1]?.i).toBe(rowCount - 1);
  });

  test("visits every non-blank row in file order", async () => {
    const path = await writeJsonl(['{"i":0}', "", '{"i":1}']);

    const seen: string[] = [];
    forEachJsonlRow(path, (line) => {
      seen.push(line);
    });

    expect(seen).toEqual(['{"i":0}', '{"i":1}']);
    // A missing file is an empty read, not a throw.
    const missing: string[] = [];
    forEachJsonlRow(join(path, "absent.jsonl"), (line) => {
      missing.push(line);
    });
    expect(missing).toEqual([]);
  });

  test("keeps strict and tolerant semantics distinct on a damaged line", async () => {
    const path = await writeJsonl(['{"v":1}', "{damaged", '{"v":3}']);

    expect(() => readJsonlFile<{ v: number }>(path)).toThrow();
    expect(readJsonlFileTolerant<{ v: number }>(path)).toEqual([
      { v: 1 },
      { v: 3 },
    ]);
  });

  test("skips a damaged final row without a trailing newline", async () => {
    const directory = await createTemporaryDirectory();
    const path = join(directory, "truncated.jsonl");
    await writeFile(path, '{"v":1}\n{"v":');

    expect(() => readJsonlFile<{ v: number }>(path)).toThrow();
    expect(readJsonlFileTolerant<{ v: number }>(path)).toEqual([{ v: 1 }]);
  });
});

describe("localTranscriptTailByteBudget", () => {
  test("is eight bytes per context token", () => {
    expect(localTranscriptTailByteBudget(128_000)).toBe(1_024_000);
  });

  test("is hard-capped at 16 MiB", () => {
    expect(LOCAL_TRANSCRIPT_TAIL_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(localTranscriptTailByteBudget(10_000_000)).toBe(
      LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
    );
  });

  test("falls back to the cap when the context window is unknown", () => {
    expect(localTranscriptTailByteBudget()).toBe(
      LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
    );
    expect(localTranscriptTailByteBudget(0)).toBe(
      LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
    );
    expect(localTranscriptTailByteBudget(-1)).toBe(
      LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
    );
    expect(localTranscriptTailByteBudget(Number.NaN)).toBe(
      LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
    );
  });

  test("takes an explicit byte budget, still capped", () => {
    expect(localTranscriptTailByteBudget(128_000, 4096)).toBe(4096);
    expect(localTranscriptTailByteBudget(undefined, 64 * 1024 * 1024)).toBe(
      LOCAL_TRANSCRIPT_TAIL_MAX_BYTES,
    );
  });
});

describe("readLocalTranscriptTailWindow byte budget", () => {
  test("stops at the budget instead of reading the whole file", async () => {
    const rowCount = 400;
    const path = await writeJsonl(
      Array.from({ length: rowCount }, (_, index) =>
        messageRow(index, "x".repeat(1000)),
      ),
    );
    const fileBytes = statSync(path).size;
    const maxTailBytes = 128 * 1024;
    // More than three budgets: the window has to grow twice and then stop.
    expect(fileBytes).toBeGreaterThan(maxTailBytes * 3);

    const result = readLocalTranscriptTailWindow(
      path,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
      Array.from({ length: rowCount }, (_, index) => `msg-${index}`),
      rowCount,
      directoryOf(path),
      directoryOf(path),
      { maxTailBytes },
    );

    // Not the whole file: the window stayed partial and said so.
    expect(result.reachedStart).toBe(false);
    expect(result.bytesRead).toBe(maxTailBytes);
    expect(result.bytesRead).toBeLessThan(fileBytes);
    expect(result.messages.length).toBeLessThan(rowCount);
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.headBytes).toBeGreaterThan(0);
    // A partial window has not seen the older rows, so it reports the caller's
    // list unchanged: the ids it lacks are unknown, not gone.
    expect(result.liveInContextIds).toHaveLength(rowCount);
  });

  test("an empty in-context list keeps the window rows by default", async () => {
    const path = await writeJsonl(
      Array.from({ length: 3 }, (_, index) => messageRow(index, `t-${index}`)),
    );

    const result = readLocalTranscriptTailWindow(
      path,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
      [],
      10,
      directoryOf(path),
      directoryOf(path),
    );

    expect(result.emptyListMode).toBe("window-rows");
    expect(result.messages.map((message) => message.id)).toEqual([
      "msg-0",
      "msg-1",
      "msg-2",
    ]);
    // The caller's list is not rewritten by the default mode.
    expect(result.liveInContextIds).toEqual([]);
  });

  test("an empty in-context list can be bounded to the newest messages", async () => {
    const path = await writeJsonl(
      Array.from({ length: 100 }, (_, index) => messageRow(index, "x")),
    );

    const result = readLocalTranscriptTailWindow(
      path,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
      [],
      10,
      directoryOf(path),
      directoryOf(path),
      { emptyListMode: "newest-messages" },
    );

    const newestIds = Array.from(
      { length: 10 },
      (_, index) => `msg-${index + 90}`,
    );
    expect(result.emptyListMode).toBe("newest-messages");
    expect(result.messages.map((message) => message.id)).toEqual(newestIds);
    expect(result.liveInContextIds).toEqual(newestIds);
  });

  test("a non-empty in-context list reports no empty-list mode", async () => {
    const path = await writeJsonl([messageRow(0, "one"), messageRow(1, "two")]);

    const result = readLocalTranscriptTailWindow(
      path,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
      ["msg-1"],
      10,
      directoryOf(path),
      directoryOf(path),
    );

    expect(result.emptyListMode).toBeNull();
    expect(result.messages.map((message) => message.id)).toEqual(["msg-1"]);
    expect(result.liveInContextIds).toEqual(["msg-1"]);
  });

  test("an unknown context window reads only the opening window", async () => {
    const rowCount = 200;
    const path = await writeJsonl(
      Array.from({ length: rowCount }, (_, index) =>
        messageRow(index, "z".repeat(1000)),
      ),
    );

    const result = readLocalTranscriptTailWindow(
      path,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
      Array.from({ length: rowCount }, (_, index) => `msg-${index}`),
      rowCount,
      directoryOf(path),
      directoryOf(path),
      { contextWindowLimit: 1000 },
    );

    expect(result.reachedStart).toBe(false);
    // 1000 tokens × 8 bytes/token is smaller than the 64 KB opening window, so
    // the budget is what bounds the read — the opening window is a ceiling too.
    expect(result.bytesRead).toBe(1000 * 8);
    expect(result.bytesRead).toBeLessThan(JSONL_READ_CHUNK_BYTES);
    expect(result.bytesRead).toBeLessThan(statSync(path).size);
  });
});

describe("a budget-limited tail window never declares a live message dead", () => {
  test("keeps every in-context id when the window stopped short of the file start", async () => {
    const rowCount = 400;
    const path = await writeJsonl(
      Array.from({ length: rowCount }, (_, index) =>
        messageRow(index, "x".repeat(1000)),
      ),
    );
    const maxTailBytes = 128 * 1024;
    const activeMessageIds = Array.from(
      { length: rowCount },
      (_, index) => `msg-${index}`,
    );

    const result = readLocalTranscriptTailWindow(
      path,
      LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
      activeMessageIds,
      rowCount,
      directoryOf(path),
      directoryOf(path),
      { maxTailBytes },
    );

    // The window is genuinely partial, so it cannot know that an older row is
    // missing: dropping its id would tell the store the message left context.
    expect(result.reachedStart).toBe(false);
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.messages.length).toBeLessThan(rowCount);
    expect(result.liveInContextIds).toEqual(activeMessageIds);
  });
});
