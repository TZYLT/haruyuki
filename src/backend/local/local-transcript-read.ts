/**
 * Byte-level JSONL reads for the local transcript.
 *
 * `readFileSync(path, "utf8")` makes the whole transcript one string before the
 * first row is parsed, so a transcript past the runtime's maximum string length
 * throws and every row becomes unreachable. These readers walk the file in
 * fixed 64 KB chunks instead and join a row that straddles a chunk boundary, so
 * file size no longer bounds what an index build, a snippet read, or a full
 * transcript load can open.
 *
 * The two readers differ only in what a malformed line means: `readJsonlFile`
 * throws (a caller that wants the damage to be its business — a migration, a
 * pinned document), `readJsonlFileTolerant` skips it (a derived, rebuildable
 * read path, where one interrupted append must not cost the other rows).
 */
import { closeSync, existsSync, openSync, readSync } from "node:fs";

/** Chunk size `forEachJsonlRow` reads at a time. */
export const JSONL_READ_CHUNK_BYTES = 64 * 1024;

/**
 * Byte ceiling for a bounded transcript tail read: eight bytes per context
 * token (the row envelope, message id and JSON punctuation around the text),
 * hard-capped at 16 MiB. The read path does not know the model's context
 * window — that lives on the conversation and agent records in local-store.ts —
 * so a caller without one gets the cap.
 */
export const LOCAL_TRANSCRIPT_TAIL_MAX_BYTES = 16 * 1024 * 1024;

const LOCAL_TRANSCRIPT_BYTES_PER_CONTEXT_TOKEN = 8;
const NEWLINE_BYTE = 0x0a;

/**
 * Byte budget for a transcript tail read: `maxTailBytes` when the caller names
 * one, otherwise eight bytes per context token (the row envelope, message id
 * and JSON punctuation around the text), clamped to the 16 MiB hard cap. An
 * unknown or non-positive context window yields the cap rather than an
 * unbounded read.
 */
export function localTranscriptTailByteBudget(
  contextWindowLimit?: number | null,
  maxTailBytes?: number,
): number {
  const implied =
    typeof contextWindowLimit === "number" &&
    Number.isFinite(contextWindowLimit) &&
    contextWindowLimit > 0
      ? contextWindowLimit * LOCAL_TRANSCRIPT_BYTES_PER_CONTEXT_TOKEN
      : LOCAL_TRANSCRIPT_TAIL_MAX_BYTES;
  return Math.min(maxTailBytes ?? implied, LOCAL_TRANSCRIPT_TAIL_MAX_BYTES);
}

/**
 * Visit every non-blank row of a JSONL file, one line at a time.
 *
 * A row is decoded only once its newline has been seen, so a multibyte
 * character split across two chunks decodes correctly; a final row without a
 * trailing newline still counts. The callback receives the raw line, so each
 * caller keeps its own meaning for a malformed row.
 */
export function forEachJsonlRow(
  path: string,
  onRow: (line: string) => void,
): void {
  if (!existsSync(path)) return;
  const buffer = Buffer.alloc(JSONL_READ_CHUNK_BYTES);
  const pending: Buffer[] = [];
  const fd = openSync(path, "r");
  try {
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      let lineStart = 0;
      for (let index = 0; index < bytesRead; index += 1) {
        if (buffer[index] !== NEWLINE_BYTE) continue;
        emitJsonlRow(pending, buffer.subarray(lineStart, index), onRow);
        lineStart = index + 1;
      }
      // Bytes of a row that continues into the next chunk keep their order.
      if (lineStart < bytesRead) {
        pending.push(Buffer.from(buffer.subarray(lineStart, bytesRead)));
      }
    }
    // The last row may have no trailing newline.
    if (pending.length > 0) emitJsonlRow(pending, undefined, onRow);
  } finally {
    closeSync(fd);
  }
}

function emitJsonlRow(
  pending: Buffer[],
  tail: Buffer | undefined,
  onRow: (line: string) => void,
): void {
  const row =
    tail === undefined
      ? Buffer.concat(pending)
      : pending.length === 0
        ? tail
        : Buffer.concat([...pending, tail]);
  pending.length = 0;
  const line = row.toString("utf8");
  if (line.trim().length === 0) return;
  onRow(line);
}

/** {@link forEachJsonlRow}, parsing every row and throwing on a malformed one. */
export function readJsonlFile<T>(path: string): T[] {
  const items: T[] = [];
  forEachJsonlRow(path, (line) => {
    items.push(JSON.parse(line) as T);
  });
  return items;
}

/**
 * {@link readJsonlFile}, skipping the lines JSON cannot parse.
 *
 * An interrupted append leaves one partial final line, and the strict reader
 * turns that into "this transcript holds no messages at all". Everything before
 * the damaged line is intact, so the damage stays on the line it happened on.
 */
export function readJsonlFileTolerant<T>(path: string): T[] {
  const items: T[] = [];
  forEachJsonlRow(path, (line) => {
    try {
      items.push(JSON.parse(line) as T);
    } catch {
      // One damaged line; the rest of the file is still readable.
    }
  });
  return items;
}
