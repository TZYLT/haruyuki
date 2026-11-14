import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { withFileLock } from "@/utils/file-lock";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";
import { getInboundClientMessageId } from "./inbound-queue";
import {
  getInputDispositionPath,
  getListenerStateDir,
} from "./listener-state-paths";
import type { IncomingMessage } from "./types";

/**
 * `input-disposition.json`: acknowledged-but-not-yet-consumed input
 * (`docs/51-6` §3). Write before ack; keep until the queue consumes; dedupe on
 * `(conversationId, clientMessageId)`; report every failure's real cause. The
 * read-modify-write runs inside the cross-process file lock.
 */

const DISPOSITION_VERSION = 1;
const MAX_ENTRIES = 1_000;
/**
 * One entry rarely exceeds a text turn, but a pasted screenshot is base64 in
 * the message parts: the OpenAI-compatible face of this repo already accepts
 * request bodies up to `MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024`
 * (`src/websocket/app-server-openai-common.ts:12`), and the upstream durable
 * queue uses the same 21 MiB shape (`MAX_DURABLE_QUEUED_INPUT_BYTES`, documented
 * as "20 MiB image + envelope headroom"). A 256 KiB cap would turn every
 * screenshot paste into `accepted:false: listener_state_capacity`, so the
 * per-entry ceiling is 20 MiB + 1 MiB of envelope headroom. The 1 000-entry
 * count cap is unchanged (`docs/51-6` §3.4).
 */
const MAX_ENTRY_BYTES = 21 * 1024 * 1024;
const LOCK_TIMEOUT_MS = 2_000;
const BUSY_REASON = "listener_state_busy";
const CAPACITY_REASON = "listener_state_capacity";

export interface InputDispositionEntry {
  conversationId: string;
  agentId: string;
  /** The idempotency key: the `clientMessageId`, or a generated one. */
  batchId: string;
  clientMessageId?: string;
  messages: unknown[];
  receivedAt: string;
}

export interface InputDispositionDocument {
  v: 1;
  entries: InputDispositionEntry[];
}

export type PersistInboundInputResult =
  | { ok: true; entry: InputDispositionEntry }
  | { ok: false; reason: string };

/**
 * Append one inbound payload, idempotently. `options.idempotencyKey` is the key
 * the caller also gives the queue item, so the dequeue cleanup addresses this
 * exact entry; it defaults to the first `client_message_id`, then to a fresh one
 * (no queue batch id exists yet at ack time — see `docs/51-6` §3.1).
 */
export async function persistInboundInput(
  incoming: IncomingMessage,
  options: {
    idempotencyKey?: string;
    /**
     * Test-only override of {@link MAX_ENTRY_BYTES}, so a capacity case does
     * not have to materialise a 21 MiB payload. Production never passes it.
     */
    maxEntryBytes?: number;
  } = {},
): Promise<PersistInboundInputResult> {
  const clientMessageId = getInboundClientMessageId(incoming);
  const entry: InputDispositionEntry = {
    conversationId: incoming.conversationId || "default",
    agentId: incoming.agentId ?? "",
    batchId:
      options.idempotencyKey ?? clientMessageId ?? `batch-${randomUUID()}`,
    ...(clientMessageId ? { clientMessageId } : {}),
    messages: incoming.messages,
    receivedAt: new Date().toISOString(),
  };
  const path = getInputDispositionPath();
  try {
    mkdirSync(getListenerStateDir(), { recursive: true });
  } catch (error) {
    return { ok: false, reason: failureReason(error) };
  }
  const outcome = await runLocked(path, () =>
    commitEntry(path, entry, options.maxEntryBytes ?? MAX_ENTRY_BYTES),
  );
  if (!outcome.ok) return { ok: false, reason: outcome.reason };
  return outcome.value;
}

/** Drop one entry once its queued batch has been consumed. */
export async function forgetInboundInput(
  conversationId: string,
  key: string,
): Promise<void> {
  const path = getInputDispositionPath();
  // A fresh harness has no ledger directory; reading it would throw ENOENT.
  if (!existsSync(getListenerStateDir())) return;
  const outcome = await runLocked(path, () => {
    const document = readDocument(path);
    const remaining = document.entries.filter(
      (entry) => !isSameEntry(entry, conversationId, key),
    );
    if (remaining.length !== document.entries.length) {
      writeDocument(path, { v: DISPOSITION_VERSION, entries: remaining });
    }
  });
  if (!outcome.ok) throw new Error(outcome.reason);
}

const isSameEntry = (
  entry: InputDispositionEntry,
  conversationId: string,
  key: string,
): boolean =>
  entry.conversationId === conversationId &&
  (entry.batchId === key || entry.clientMessageId === key);

function commitEntry(
  path: string,
  entry: InputDispositionEntry,
  maxEntryBytes: number,
): PersistInboundInputResult {
  const document = readDocument(path);
  const existing = document.entries.find((candidate) =>
    isSameEntry(candidate, entry.conversationId, entry.batchId),
  );
  if (existing) return { ok: true, entry: existing };
  if (
    document.entries.length >= MAX_ENTRIES ||
    Buffer.byteLength(JSON.stringify(entry), "utf8") > maxEntryBytes
  ) {
    return { ok: false, reason: CAPACITY_REASON };
  }
  writeDocument(path, {
    v: DISPOSITION_VERSION,
    entries: [...document.entries, entry],
  });
  return { ok: true, entry };
}

/** Missing file = empty document; unparseable = archived then empty (§3.6). */
function readDocument(path: string): InputDispositionDocument {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { v: DISPOSITION_VERSION, entries: [] };
    }
    // A directory or EACCES in the file's place: archiving would move
    // something the ledger does not own, so report it instead.
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<InputDispositionDocument>;
    if (parsed.v !== DISPOSITION_VERSION || !Array.isArray(parsed.entries)) {
      throw new Error("unexpected input-disposition document shape");
    }
    return { v: DISPOSITION_VERSION, entries: parsed.entries };
  } catch {
    archiveCorrupt(path);
    return { v: DISPOSITION_VERSION, entries: [] };
  }
}

function archiveCorrupt(path: string): void {
  // Colons are legal in ISO 8601 but not in Windows file names.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const archived = `${path}.corrupt-${stamp}`;
  renameSync(path, archived);
  console.warn(`[input-disposition] archived ${path} as ${archived}`);
}

/** Write the whole document: temp file, fsync, then atomic rename. */
function writeDocument(path: string, document: InputDispositionDocument): void {
  const temporaryPath = join(
    getListenerStateDir(),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const fd = openSync(temporaryPath, "w");
  try {
    writeSync(fd, JSON.stringify(document));
    // Without the fsync a crash can leave a zero-length rename target.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSyncWithRetry(temporaryPath, path);
  } catch (error) {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // A leftover `.tmp` is noise; the original error is the signal.
    }
    throw error;
  }
}

/** Never a silent "write skipped, ack anyway" (`docs/51-6` §3.5). */
async function runLocked<T>(
  path: string,
  fn: () => T,
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  let entered = false;
  try {
    const value = await withFileLock(
      `${path}.lock`,
      async () => {
        entered = true;
        return fn();
      },
      { timeoutMs: LOCK_TIMEOUT_MS, reapOnlyDeadOwner: true },
    );
    return { ok: true, value };
  } catch (error) {
    // `entered` keeps contention distinct from a failed critical section.
    return { ok: false, reason: entered ? failureReason(error) : BUSY_REASON };
  }
}

function failureReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  const detail =
    code ?? (error instanceof Error ? error.message : String(error));
  return `listener_state_write_failed:${detail}`;
}
