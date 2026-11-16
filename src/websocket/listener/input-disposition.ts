import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { getBackend } from "@/backend";
import { withFileLock } from "@/utils/file-lock";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";
import { isHiddenConversation } from "./hidden-conversation-guard";
import {
  type EnqueueInboundUserMessageResult,
  getInboundClientMessageId,
  getInboundClientMessageIds,
} from "./inbound-queue";
import {
  getInputDispositionPath,
  getListenerStateDir,
} from "./listener-state-paths";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerRuntime,
} from "./types";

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
/**
 * Whole-document ceiling (`docs/51-6` §3.4). Startup reports it and refuses to
 * replay; it must never trim entries, because trimming *is* message loss.
 */
const MAX_DOCUMENT_BYTES = 128 * 1024 * 1024;
/** A temp file this old cannot belong to a live writer (`docs/51-6` §3.6). */
const STALE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
/** `.input-disposition.` prefix, and only `.tmp` names, are ours to delete. */
const TEMP_PREFIX = ".input-disposition.";
/**
 * The sibling ledger's temp files, from `writeLinesAtomically` in
 * `pending-tool-calls.ts`. §2 lists `.pending-tool-calls.<pid>.<rand>.tmp` as a
 * temp class the startup sweep is meant to recognise, and that sweep only ran
 * for this file's prefix: a crash inside the tool-call rewrite — or a rename
 * the retry budget did not save — orphaned one file per occurrence, forever.
 */
const PENDING_TOOL_CALLS_TEMP_PREFIX = ".pending-tool-calls.";
const TEMP_PREFIXES = [TEMP_PREFIX, PENDING_TOOL_CALLS_TEMP_PREFIX];
const TEMP_SUFFIX = ".tmp";
const DOCUMENT_TOO_LARGE_REASON = "listener_state_document_too_large";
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
  /**
   * The rest of the `IncomingMessage` envelope, minus the fields already
   * spelled out above (`type`/`agentId`/`conversationId`/`messages`).
   *
   * A queued turn is not just its messages: `noCoalesce` and `processOwnedTurn`
   * decide whether the turn owns its output and may share a batch, and
   * `excludeInteractiveTools` / `responseFormat` / `clientToolAllowlist` reach
   * the send. Replaying only `messages` therefore resurrects the text but not
   * the turn: an HTTP-bridge turn loses `processOwnedTurn` and then waits for a
   * subscriber that never attaches, and a no-coalesce turn gets merged into
   * someone else's batch. `docs/51-6` §3.3 says to re-enqueue the entry, so the
   * entry has to carry everything the first enqueue carried.
   */
  envelope?: Record<string, unknown>;
  /**
   * Failed replay attempts (`docs/51-6` §3.3). Absent until the first failure;
   * the entry stays on disk so the next startup tries again.
   */
  attempts?: number;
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
    ...envelopeOf(incoming),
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

/**
 * Read the ledger for startup replay (`docs/51-6` §3.3).
 *
 * Lock-free: writes replace the file with an atomic rename, so a reader sees
 * either the old or the new document, never a half one. A missing directory or
 * file is an empty ledger; unparseable JSON is archived (§3.6) then read as
 * empty. Any other I/O failure (a directory in the file's place, EACCES)
 * propagates, because replay must report it rather than pretend the ledger is
 * empty.
 */
export function readInputDispositions(): InputDispositionEntry[] {
  if (!existsSync(getListenerStateDir())) return [];
  return readDocument(getInputDispositionPath()).entries;
}

/** Remove one entry by its idempotency key (or `batchId`). */
export async function removeInputDispositionEntry(
  conversationId: string,
  key: string,
): Promise<void> {
  await forgetInboundInput(conversationId, key);
}

/**
 * Delete our own `.tmp` files older than 24 hours (§3.6).
 *
 * Both listener-state ledgers write through a temp file that is renamed into
 * place, so both prefixes are eligible. Only an exact prefix and the `.tmp`
 * suffix match, so a foreign temp file in the same directory survives. A live
 * writer holds its temp for milliseconds; the 24-hour age is what makes deletion
 * safe without inspecting the owner.
 *
 * @returns how many stale temp files were removed.
 */
export function cleanupStaleInputDispositionTemps(): number {
  const directory = getListenerStateDir();
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const name of names) {
    if (
      !name.endsWith(TEMP_SUFFIX) ||
      !TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))
    )
      continue;
    const path = join(directory, name);
    try {
      const stats = statSync(path);
      if (!stats.isFile()) continue;
      if (Date.now() - stats.mtimeMs < STALE_TEMP_MAX_AGE_MS) continue;
      unlinkSync(path);
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      console.warn(
        `[input-disposition] could not remove stale temp ${path}: ${describeError(error)}`,
      );
    }
  }
  return removed;
}

/**
 * Startup replay summary (`docs/51-6` §3.3). `discarded` counts every removed
 * entry that was not replayed: already consumed, hidden, or the conversation is
 * gone. `kept` counts entries left on disk after a refused enqueue.
 */
export type ReplayInputDispositionsResult =
  | { ok: true; replayed: number; discarded: number; kept: number }
  | {
      ok: false;
      reason: string;
      replayed: number;
      discarded: number;
      kept: number;
    };

/**
 * Everything replay needs from the listener, passed in rather than imported:
 * the queue's ordinary enqueue/pump path (§5.3 forbids bypassing queue gating)
 * and the non-creating conversation lookups.
 */
export interface ReplayInputDispositionsDeps {
  /**
   * In-process queue runtime for a conversation that exists. Creating it is
   * memory-only; it must not create the backend conversation.
   */
  getConversationRuntime: (
    agentId: string,
    conversationId: string,
  ) => ConversationRuntime | null;
  /** Ordinary inbound enqueue path (`enqueueInboundUserMessageWithReason`). */
  enqueue: (
    runtime: ConversationRuntime,
    incoming: IncomingMessage,
    fallbackClientMessageId?: string,
  ) => EnqueueInboundUserMessageResult;
  /** Ordinary pump scheduling, already bound to transport/options by the caller. */
  scheduleQueuePump: (runtime: ConversationRuntime) => void;
  /** §51-5 read-only hidden guard; defaults to `isHiddenConversation`. */
  isHiddenConversation?: (conversationId: string) => Promise<boolean>;
  /** Non-creating existence check; defaults to a `listConversations` lookup. */
  conversationExists?: (conversationId: string) => Promise<boolean>;
  trackListenerError?: (
    errorType: string,
    error: unknown,
    context: string,
  ) => void;
  warn?: (message: string) => void;
  /**
   * Test-only override of {@link MAX_DOCUMENT_BYTES}, so the capacity case does
   * not have to materialise a 128 MiB file. Production never passes it.
   */
  maxDocumentBytes?: number;
}

/**
 * Replay acknowledged-but-unconsumed input at listener start (`docs/51-6` §3.3).
 *
 * Per entry, in order:
 * 1. already in the queue (or registered by the pump) → consumed, drop it;
 * 2. hidden conversation (non-creating §51-5 guard) → discarded, drop it;
 * 3. conversation no longer exists (non-creating lookup) → discarded, drop it;
 * 4. otherwise enqueue through the ordinary path and drop it on success.
 * A failed enqueue keeps the entry, bumps `attempts`, and logs; the next start
 * retries. The document is never deleted: an empty `{"v":1,"entries":[]}` is
 * left behind so "missing file" and "unwritable directory" stay distinguishable.
 *
 * The whole-document ceiling (§3.4) returns `{ok:false}` *without* cleaning
 * anything. Throwing was the alternative; a result is used instead so the
 * startup caller can log and continue without exception plumbing, and so a
 * focused test can assert the reason directly.
 */
export async function replayInputDispositions(
  listener: ListenerRuntime,
  deps: ReplayInputDispositionsDeps,
): Promise<ReplayInputDispositionsResult> {
  const warn =
    deps.warn ??
    ((message: string) => console.warn(`[input-disposition] ${message}`));
  const report = (
    errorType: string,
    error: unknown,
    context: string,
    message: string,
  ): void => {
    warn(message);
    deps.trackListenerError?.(errorType, error, context);
  };
  const empty = (reason: string): ReplayInputDispositionsResult => ({
    ok: false,
    reason,
    replayed: 0,
    discarded: 0,
    kept: 0,
  });

  try {
    cleanupStaleInputDispositionTemps();
  } catch (error) {
    // Temp cleanup is housekeeping; it must not stop replay.
    report(
      "listener_state_temp_cleanup_failed",
      error,
      "listener_input_disposition_replay",
      `stale temp cleanup failed: ${describeError(error)}`,
    );
  }

  const path = getInputDispositionPath();
  const maxDocumentBytes = deps.maxDocumentBytes ?? MAX_DOCUMENT_BYTES;
  try {
    if (statSync(path).size > maxDocumentBytes) {
      report(
        "listener_state_document_too_large",
        new Error(DOCUMENT_TOO_LARGE_REASON),
        "listener_input_disposition_replay",
        `document exceeds ${maxDocumentBytes} bytes; refusing to replay and leaving it untouched`,
      );
      return empty(DOCUMENT_TOO_LARGE_REASON);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      report(
        "listener_state_read_failed",
        error,
        "listener_input_disposition_replay",
        `could not stat ledger: ${describeError(error)}`,
      );
      return empty(failureReason(error));
    }
  }

  let entries: InputDispositionEntry[];
  try {
    entries = readInputDispositions();
  } catch (error) {
    report(
      "listener_state_read_failed",
      error,
      "listener_input_disposition_replay",
      `could not read ledger: ${describeError(error)}`,
    );
    return empty(failureReason(error));
  }

  const hiddenByConversation = new Map<string, Promise<boolean>>();
  const existsByConversation = new Map<string, Promise<boolean>>();
  const hiddenCheck = deps.isHiddenConversation ?? isHiddenConversation;
  const existsCheck =
    deps.conversationExists ?? conversationExistsWithoutCreating;
  let replayed = 0;
  let discarded = 0;
  let kept = 0;

  for (const entry of entries) {
    const key = entry.clientMessageId ?? entry.batchId;
    const inbound = toIncomingMessage(entry);

    if (isAlreadyConsumed(listener, entry, key)) {
      discarded += 1;
      await removeReplayedEntry(entry.conversationId, key, warn);
      continue;
    }

    const hidden = await memoized(
      hiddenByConversation,
      entry.conversationId,
      hiddenCheck,
      false,
    );
    if (hidden) {
      discarded += 1;
      warn(
        `dropped replayed input ${key}: conversation ${entry.conversationId} is hidden`,
      );
      await removeReplayedEntry(entry.conversationId, key, warn);
      continue;
    }

    const exists = await memoized(
      existsByConversation,
      entry.conversationId,
      existsCheck,
      true,
    );
    if (!exists) {
      discarded += 1;
      warn(
        `dropped replayed input ${key}: conversation ${entry.conversationId} no longer exists`,
      );
      await removeReplayedEntry(entry.conversationId, key, warn);
      continue;
    }

    let scoped: ConversationRuntime | null = null;
    try {
      scoped = deps.getConversationRuntime(entry.agentId, entry.conversationId);
    } catch (error) {
      warn(
        `could not resolve runtime for ${entry.conversationId}: ${describeError(error)}`,
      );
    }
    if (!scoped) {
      kept += 1;
      await bumpReplayAttempts(entry.conversationId, key, warn);
      continue;
    }

    let enqueued: EnqueueInboundUserMessageResult;
    try {
      enqueued = deps.enqueue(scoped, inbound, key);
    } catch (error) {
      enqueued = { ok: false, reason: describeError(error) };
    }
    if (!enqueued.ok) {
      kept += 1;
      await bumpReplayAttempts(entry.conversationId, key, warn);
      warn(
        `replay enqueue refused for ${key} (${enqueued.reason}); keeping the entry`,
      );
      continue;
    }

    replayed += 1;
    try {
      deps.scheduleQueuePump(scoped);
    } catch (error) {
      warn(
        `replayed ${key} but could not schedule the pump: ${describeError(error)}`,
      );
    }
    await removeReplayedEntry(entry.conversationId, key, warn);
  }

  return { ok: true, replayed, discarded, kept };
}

/** Rebuild the exact inbound payload a queued batch would have carried. */
function toIncomingMessage(entry: InputDispositionEntry): IncomingMessage {
  return {
    type: "message",
    ...(entry.agentId ? { agentId: entry.agentId } : {}),
    conversationId: entry.conversationId,
    messages: entry.messages as IncomingMessage["messages"],
    // `docs/51-6` §3.3: re-enqueue the entry, not a reduced version of it. The
    // flags restored here are exactly the ones {@link envelopeOf} stored.
    ...(entry.envelope ?? {}),
  } as IncomingMessage;
}

/**
 * The `IncomingMessage` fields {@link toIncomingMessage} does not spell out.
 *
 * Only own enumerable primitives survive JSON, which is all the ledger can
 * promise; `undefined` is dropped so an absent flag stays absent on the way
 * back (`exactOptionalPropertyTypes`).
 */
function envelopeOf(incoming: IncomingMessage): {
  envelope?: Record<string, unknown>;
} {
  const {
    type: _type,
    agentId: _agentId,
    conversationId: _conversationId,
    messages: _messages,
    ...rest
  } = incoming as IncomingMessage & Record<string, unknown>;
  const envelope = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined),
  );
  return Object.keys(envelope).length > 0 ? { envelope } : {};
}

/**
 * Has this key already reached the queue (or a pump-registered batch)?
 *
 * `queuedMessagesByItemId` is the enqueue path's own registration and
 * `dequeuedClientMessageIdsByBatchId` is the pump's registration of a batch it
 * already consumed; either one means replay must not enqueue a second copy.
 */
function isAlreadyConsumed(
  listener: ListenerRuntime,
  entry: InputDispositionEntry,
  key: string,
): boolean {
  for (const scoped of listener.conversationRuntimes.values()) {
    if (scoped.conversationId !== entry.conversationId) continue;
    const inQueue = scoped.queueRuntime.items.some(
      (item) =>
        item.clientMessageId === key &&
        (item.conversationId === undefined ||
          item.conversationId === entry.conversationId),
    );
    if (inQueue) return true;
    for (const inbound of scoped.queuedMessagesByItemId.values()) {
      if (getInboundClientMessageIds(inbound).includes(key)) return true;
    }
    for (const keys of scoped.dequeuedClientMessageIdsByBatchId.values()) {
      if (keys.includes(key)) return true;
    }
  }
  return false;
}

/** Non-creating existence lookup; mirrors the hidden guard's list-not-retrieve rule. */
async function conversationExistsWithoutCreating(
  conversationId: string,
): Promise<boolean> {
  // The implicit conversation is never listed by the backend.
  if (conversationId === "default") return true;
  try {
    const rows = await getBackend().listConversations({
      summary_search: conversationId,
      include_hidden: true,
      limit: 100,
    });
    return rows.some((row) => row.id === conversationId);
  } catch (error) {
    // Fail open: assuming "missing" would silently discard accepted input.
    console.warn(
      `[input-disposition] conversation lookup failed for ${conversationId}; assuming it exists: ${describeError(error)}`,
    );
    return true;
  }
}

/** Memoise one lookup per conversation for the duration of a replay pass. */
function memoized(
  cache: Map<string, Promise<boolean>>,
  conversationId: string,
  check: (conversationId: string) => Promise<boolean>,
  fallbackOnError: boolean,
): Promise<boolean> {
  const existing = cache.get(conversationId);
  if (existing) return existing;
  const pending = check(conversationId).catch((error: unknown) => {
    console.warn(
      `[input-disposition] replay lookup failed for ${conversationId}; assuming ${fallbackOnError ? "exists" : "not hidden"}: ${describeError(error)}`,
    );
    return fallbackOnError;
  });
  cache.set(conversationId, pending);
  return pending;
}

/** Remove one replayed entry; a failure leaves it for the next start. */
async function removeReplayedEntry(
  conversationId: string,
  key: string,
  warn: (message: string) => void,
): Promise<void> {
  try {
    await removeInputDispositionEntry(conversationId, key);
  } catch (error) {
    warn(
      `could not remove replayed entry ${conversationId}/${key}: ${describeError(error)}`,
    );
  }
}

/** Record a failed replay attempt (bounded by the entry-count cap). */
async function bumpReplayAttempts(
  conversationId: string,
  key: string,
  warn: (message: string) => void,
): Promise<void> {
  const path = getInputDispositionPath();
  if (!existsSync(getListenerStateDir())) return;
  try {
    const outcome = await runLocked(path, () => {
      const document = readDocument(path);
      if (
        !document.entries.some((entry) =>
          isSameEntry(entry, conversationId, key),
        )
      ) {
        return;
      }
      writeDocument(path, {
        v: DISPOSITION_VERSION,
        entries: document.entries.map((entry) =>
          isSameEntry(entry, conversationId, key)
            ? { ...entry, attempts: (entry.attempts ?? 0) + 1 }
            : entry,
        ),
      });
    });
    if (!outcome.ok) throw new Error(outcome.reason);
  } catch (error) {
    warn(
      `could not record replay attempt for ${conversationId}/${key}: ${describeError(error)}`,
    );
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
