/**
 * Notes store — the JSONL queue plumbing two per-agent note queues share.
 *
 * `agent/dream/dream-notes.ts` and `agent/agent-notes.ts` both keep one JSONL
 * file per agent under the harness home and both rewrite it through temp +
 * rename. The dream queue grew those rules first (D41); only the storage half
 * lives here, so the dream queue keeps its domain semantics and the cross-agent
 * queue inherits the same failure policy. Caps, idempotency and domain fields
 * stay out: a note is opaque to this module.
 *
 * Failure policy (load-bearing): a corrupt line is skipped with a debug line, an
 * unreadable or missing file is an empty queue, an append is one write so two
 * writers cannot interleave half a line, and a rewrite that cannot rename is
 * thrown to the caller instead of falling back to an in-place write. Layer:
 * `agent/` — imports `utils/`.
 */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { appHomePath } from "@/utils/app-paths";
import { debugWarn } from "@/utils/debug";
import { renameAsyncWithRetry } from "@/utils/rename-sync-with-retry";

/** Which queue a path belongs to. `agent` is the cross-agent message queue. */
export type NotesKind = "agent" | "dream";

/**
 * Directory per kind. `dream` keeps the `<home>/dream/notes/…` path it has always
 * had: moving it would strand queues on disk and its tests pin that path. The
 * cross-agent queue is new, so it gets the generic `<home>/notes/<kind>/…` shape.
 */
const NOTES_KIND_DIRS: Readonly<Record<NotesKind, readonly string[]>> = {
  agent: ["notes", "agent"],
  dream: ["dream", "notes"],
};

/**
 * One file-system-safe path segment for the queue owner: a slash or colon would
 * create directories or fail on Windows, and the `.jsonl` suffix means even a
 * `..` id cannot escape the notes directory.
 */
function fileSegment(ownerId: string): string {
  const safe = ownerId.replace(/[^A-Za-z0-9._-]/g, "_");
  return safe.length > 0 ? safe : "unknown-agent";
}

/** `<harness home>/<kind dir>/<owner>.jsonl` — resolved per call. */
export function notesPath(kind: NotesKind, ownerId: string): string {
  const dirs = NOTES_KIND_DIRS[kind];
  return appHomePath([...dirs, `${fileSegment(ownerId)}.jsonl`]);
}

/**
 * Append one record as a single JSON line, so concurrent writers cannot
 * interleave partial lines. Failures are thrown; the caller owns the error text.
 */
export async function appendNoteLine(
  path: string,
  record: unknown,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
}

export interface ReadNoteLinesResult<T> {
  /** Parsed records in file order (oldest first). */
  records: T[];
  /** Lines this queue's parser refused; skipped, not repaired. */
  damaged: number;
  /** Whether the file exists — a missing queue is not an error. */
  existed: boolean;
}

/**
 * Read the queue in file order, skipping corrupt and unparseable lines.
 *
 * `parseLine` is what makes "corrupt" mean something for a typed queue: a line
 * that is valid JSON but not a valid record (an older build's shape, a
 * half-written object) must be skipped exactly like a syntax error. A missing
 * file is an empty queue; any other read error is logged and treated as empty —
 * a queue that cannot be read must not take a turn down.
 */
export async function readNoteLines<T>(
  path: string,
  parseLine?: (value: unknown) => T | null,
): Promise<ReadNoteLinesResult<T>> {
  const parse =
    parseLine ??
    ((value: unknown) =>
      typeof value === "object" && value !== null ? (value as T) : null);
  let body: string;
  try {
    body = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      debugWarn("notes-store", `could not read ${path}: ${String(error)}`);
    }
    return { records: [], damaged: 0, existed: false };
  }
  const records: T[] = [];
  let damaged = 0;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      damaged += 1;
      continue;
    }
    const record = parse(parsed);
    if (record === null) {
      damaged += 1;
      continue;
    }
    records.push(record);
  }
  if (damaged > 0) {
    debugWarn("notes-store", `skipped ${damaged} corrupt line(s) in ${path}`);
  }
  return { records, damaged, existed: true };
}

/**
 * Replace the whole file with `records`, through a temp file + rename. The
 * rename goes through `renameAsyncWithRetry`, which retries only the Windows
 * sharing violations a freshly written temp file can hit; when it still fails
 * the error propagates, because the one thing that must never happen here is
 * rewriting the live file in place — a crash mid-write would leave a truncated
 * queue. Callers decide whether a failed rewrite is fatal (C-07's decision, same
 * as the usage ledger and the notification history store).
 */
export async function rewriteNoteLines(
  path: string,
  records: readonly unknown[],
): Promise<void> {
  const body =
    records.length === 0
      ? ""
      : `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp`;
  await writeFile(tempPath, body, "utf8");
  await renameAsyncWithRetry(tempPath, path);
}
