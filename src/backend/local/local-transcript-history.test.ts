import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_TRANSCRIPT_MESSAGE_FORMAT } from "@/backend/local/local-transcript";
import {
  LOCAL_OMITTED_IMAGE_PLACEHOLDER,
  pageLocalTranscriptTail,
  readLocalTranscriptRowsForHistory,
} from "@/backend/local/local-transcript-history";

type Row = Record<string, unknown>;

function entryRow(id: string, content: unknown[]): Row {
  return {
    type: "message",
    id: `row-${id}`,
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { id, role: "user", content },
  };
}

function textPart(text: string): Row {
  return { type: "text", text };
}

function imagePart(data: string): Row {
  return { type: "image", mimeType: "image/png", data };
}

/** One entry row whose text body fills `textBytes`, for window-size tests. */
function sizedRow(index: number, textBytes = 1000): string {
  return JSON.stringify(
    entryRow(`msg-${index}`, [textPart("x".repeat(textBytes))]),
  );
}

async function withJsonl(
  rows: readonly (Row | string)[],
  run: (path: string) => Promise<void> | void,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "haru-transcript-history-"));
  const path = join(dir, "messages.jsonl");
  try {
    const lines = rows.map((row) =>
      typeof row === "string" ? row : JSON.stringify(row),
    );
    await writeFile(path, `${lines.join("\n")}\n`);
    await run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function contentOf(row: unknown): unknown[] {
  const message = (row as Row).message as Row;
  return message.content as unknown[];
}

describe("readLocalTranscriptRowsForHistory", () => {
  test("omits an out-of-context image and keeps everything else", async () => {
    const session = {
      type: "session",
      version: 3,
      id: "conversation-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/tmp",
    };
    await withJsonl(
      [
        session,
        entryRow("in-context", [
          textPart("what is in this picture?"),
          imagePart("IN-CONTEXT-BYTES"),
        ]),
        entryRow("compacted-away", [
          textPart("look at this"),
          imagePart("OUT-OF-CONTEXT-BYTES"),
        ]),
        entryRow("text-only", [textPart("no image here")]),
      ],
      async (path) => {
        const original = await readFile(path, "utf8");
        const rows = readLocalTranscriptRowsForHistory(path, ["in-context"]);

        expect(rows).toHaveLength(4);
        // The in-context image is untouched.
        expect(contentOf(rows[1])).toEqual([
          textPart("what is in this picture?"),
          imagePart("IN-CONTEXT-BYTES"),
        ]);
        // The out-of-context image becomes a placeholder...
        expect(contentOf(rows[2])).toEqual([
          textPart("look at this"),
          { type: "text", text: LOCAL_OMITTED_IMAGE_PLACEHOLDER },
        ]);
        // ...and nothing else about the row changed.
        expect((rows[2] as Row).id).toBe("row-compacted-away");
        expect(rows[3]).toEqual(
          entryRow("text-only", [textPart("no image here")]),
        );
        expect(rows[0]).toEqual(session);
        // In memory only: the transcript is not rewritten.
        expect(await readFile(path, "utf8")).toBe(original);
      },
    );
  });

  test("an empty in-context list keeps every image", async () => {
    await withJsonl(
      [
        entryRow("first", [imagePart("FIRST-BYTES")]),
        entryRow("second", [imagePart("SECOND-BYTES")]),
      ],
      (path) => {
        const rows = readLocalTranscriptRowsForHistory(path, []);
        expect(contentOf(rows[0])).toEqual([imagePart("FIRST-BYTES")]);
        expect(contentOf(rows[1])).toEqual([imagePart("SECOND-BYTES")]);
      },
    );
  });

  test("a transcript that does not exist reads as no rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "haru-transcript-history-"));
    try {
      expect(
        readLocalTranscriptRowsForHistory(join(dir, "messages.jsonl"), []),
      ).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a damaged row fails the read instead of shortening history", async () => {
    // This path feeds the store's full-history load, where a corrupt transcript
    // is the caller's business (the unread-head check and the repair command):
    // reading around it would make a damaged log look merely short.
    await withJsonl(
      [entryRow("good", [textPart("intact")]), "{corrupt"],
      (path) => {
        expect(() => readLocalTranscriptRowsForHistory(path, [])).toThrow();
      },
    );
  });
});

describe("pageLocalTranscriptTail", () => {
  test("grows from the newest rows toward the file start", async () => {
    const rowCount = 100;
    const rows = Array.from({ length: rowCount }, (_, index) =>
      sizedRow(index),
    );
    await withJsonl(rows, async (path) => {
      const fileBytes = statSync(path).size;
      expect(fileBytes).toBeGreaterThan(64 * 1024);
      // Small enough that a doubled window reaches the start.
      expect(fileBytes).toBeLessThan(128 * 1024);

      const seen: { messages: number; reachedStart: boolean }[] = [];
      const accepted = pageLocalTranscriptTail(
        {
          messagesPath: path,
          messageFormat: LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
          activeMessageIds: [],
          storageDir: tmpdir(),
          conversationDir: tmpdir(),
        },
        (page) => {
          seen.push({
            messages: page.messages.length,
            reachedStart: page.reachedStart,
          });
          return page.reachedStart
            ? { done: true, value: page.messages }
            : { done: false };
        },
      );

      // The opening 64 KB window starts inside a row: that half row is dropped,
      // not parsed, and the page is the file's newest rows.
      expect(seen[0]?.reachedStart).toBe(false);
      expect(seen[0]?.messages).toBeGreaterThan(0);
      expect(seen[0]?.messages).toBeLessThan(rowCount);
      // The next window doubles and reaches the first row.
      expect(seen).toHaveLength(2);
      expect(seen[1]?.reachedStart).toBe(true);
      expect(seen[1]?.messages).toBe(rowCount);

      // Oldest first inside a window: the caller reverses for a newest-first view.
      expect(accepted?.map((message) => message.id)).toEqual(
        Array.from({ length: rowCount }, (_, index) => `msg-${index}`),
      );
    });
  });

  test("returns undefined when the file has no rows to accept", async () => {
    const dir = await mkdtemp(join(tmpdir(), "haru-transcript-history-"));
    try {
      const calls: number[] = [];
      const result = pageLocalTranscriptTail(
        {
          messagesPath: join(dir, "messages.jsonl"),
          messageFormat: LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
          activeMessageIds: [],
          storageDir: dir,
          conversationDir: dir,
        },
        (page) => {
          calls.push(page.messages.length);
          return { done: false };
        },
      );
      expect(result).toBeUndefined();
      // The reader reports an empty file as "start reached" on the first page.
      expect(calls).toEqual([0]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a window boundary inside a row drops the half row", async () => {
    const rowCount = 100;
    await withJsonl(
      Array.from({ length: rowCount }, (_, index) => sizedRow(index)),
      (path) => {
        const fileBytes = statSync(path).size;
        expect(fileBytes).toBeGreaterThan(64 * 1024);
        const firstPage = pageLocalTranscriptTail(
          {
            messagesPath: path,
            messageFormat: LOCAL_TRANSCRIPT_MESSAGE_FORMAT,
            activeMessageIds: [],
            storageDir: tmpdir(),
            conversationDir: tmpdir(),
          },
          (page) => ({ done: true, value: page }),
        );
        // The opening window starts inside a row; that half row is skipped
        // rather than parsed into a broken message, so the page is a clean
        // suffix of whole rows ending at the newest one.
        expect(firstPage?.reachedStart).toBe(false);
        const ids = firstPage?.messages.map((message) => message.id) ?? [];
        expect(ids.length).toBeGreaterThan(0);
        expect(ids.length).toBeLessThan(rowCount);
        expect(ids).not.toContain("msg-0");
        expect(ids.at(-1)).toBe(`msg-${rowCount - 1}`);
        const firstIndex = Number(ids[0]?.replace("msg-", ""));
        expect(ids).toEqual(
          Array.from(
            { length: ids.length },
            (_, offset) => `msg-${firstIndex + offset}`,
          ),
        );
      },
    );
  });
});
