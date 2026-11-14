import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { ApprovalResult } from "@/agent/approval-execution";
import type {
  PendingToolCallEvidenceLookup,
  PendingToolCallOutcome,
  PendingToolCallRecoveryStatus,
} from "@/agent/turn-recovery-policy";
import { forEachJsonlRow } from "@/backend/local/local-transcript-read";
import { withFileLock } from "@/utils/file-lock";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";
import {
  getListenerStateDir,
  getPendingToolCallsPath,
} from "./listener-state-paths";

/**
 * `pending-tool-calls.jsonl`: the tool-execution intent ledger (`docs/51-6` §4).
 *
 * A `start` line is appended before a tool call may produce any side effect, and
 * a `result` line after it settles (including failures). Recovery turns that
 * evidence into one of three verdicts — completed / started / unstarted — so a
 * restart never executes a call twice merely because it cannot remember it.
 *
 * The file is append-only. Trimming the oldest `start` lines would turn
 * "started, no result" into "never started", i.e. deny into approve; §4.5 calls
 * that the one rule where failing is better than optimising.
 */

export const PENDING_TOOL_CALLS_VERSION = 1;

/** `docs/51-6` §4.5: unheld appends above this size could interleave. */
export const PENDING_TOOL_CALLS_MAX_UNLOCKED_LINE_BYTES = 4 * 1024;

const PENDING_TOOL_CALLS_LOCK_TIMEOUT_MS = 2_000;

export interface PendingToolCallStart {
  runId: string;
  toolCallId: string;
  toolName: string;
  conversationId: string;
  agentId: string;
}

export interface PendingToolCallStartLine extends PendingToolCallStart {
  v: 1;
  kind: "start";
  /** UTC ISO 8601 (local evidence, not wire — see §6). */
  startedAt: string;
}

export interface PendingToolCallResult {
  runId: string;
  toolCallId: string;
  outcome: PendingToolCallOutcome;
}

export interface PendingToolCallResultLine extends PendingToolCallResult {
  v: 1;
  kind: "result";
  /** UTC ISO 8601. */
  finishedAt: string;
}

export type PendingToolCallLine =
  | PendingToolCallStartLine
  | PendingToolCallResultLine;

/**
 * What the ledger holds for one read. `badLineCount` counts unparseable rows and
 * rows carrying an unknown `v`/`kind`: both are "unknown evidence", which the
 * three-way split maps to `started` (conservative deny). `unreadable` means the
 * file could not be read at all and everything is treated the same way.
 *
 * `exists` is the batch-level "no evidence at all" flag: the file is absent, so
 * nothing was ever recorded for this conversation. R11 resolves that case to
 * `started` too — a pre-ledger install may have executed the call under a build
 * that did not record intent, and re-running it is the unrecoverable mistake.
 * A listener started for the first time has no pending approvals anyway, so this
 * conservative branch costs nothing there.
 */
export interface PendingToolCallEvidence {
  starts: Map<string, PendingToolCallStartLine>;
  results: Map<string, PendingToolCallResultLine>;
  badLineCount: number;
  unreadable: boolean;
  exists: boolean;
}

export interface PendingToolCallWriteOptions {
  /**
   * Test-only override of @see PENDING_TOOL_CALLS_MAX_UNLOCKED_LINE_BYTES so a
   * boundary case does not have to materialise a 4 KiB id. Production never
   * passes it.
   */
  maxUnlockedLineBytes?: number;
  /** Test-only override of the cross-process lock wait. */
  lockTimeoutMs?: number;
  /**
   * Test-only replacement for the env-gated crash hook. It runs after the line
   * is durable and before the caller's next side effect, exactly where
   * `HARUYUKI_DEBUG_CRASH_AFTER_TOOL_START` kills the process.
   */
  crashAfterWrite?: () => void;
}

/**
 * Debug/test crash injection (`docs/51-6` §7.2): kill the process right after
 * the start row is durable, so a test can prove recovery denies the call instead
 * of executing it twice. Gated on an env var that production never sets, which
 * is the only reason `process.exit` is allowed here.
 */
export function maybeCrashAfterToolStart(): void {
  if (process.env.HARUYUKI_DEBUG_CRASH_AFTER_TOOL_START === "1") {
    process.exit(137);
  }
}

export function serializePendingToolCallStartLine(
  entry: PendingToolCallStart,
): string {
  const line: PendingToolCallStartLine = {
    v: PENDING_TOOL_CALLS_VERSION,
    kind: "start",
    runId: entry.runId,
    toolCallId: entry.toolCallId,
    toolName: entry.toolName,
    conversationId: entry.conversationId,
    agentId: entry.agentId,
    startedAt: new Date().toISOString(),
  };
  return JSON.stringify(line);
}

export function serializePendingToolCallResultLine(
  entry: PendingToolCallResult,
): string {
  const line: PendingToolCallResultLine = {
    v: PENDING_TOOL_CALLS_VERSION,
    kind: "result",
    runId: entry.runId,
    toolCallId: entry.toolCallId,
    outcome: entry.outcome,
    finishedAt: new Date().toISOString(),
  };
  return JSON.stringify(line);
}

/**
 * Append the intent record that must exist before any side effect (§4.3). The
 * write is flushed (`fsync`) before this returns; a rejection means the caller
 * must not execute that call.
 */
export async function appendPendingToolCallStart(
  entry: PendingToolCallStart,
  options: PendingToolCallWriteOptions = {},
): Promise<void> {
  await appendPendingToolCallLine(
    serializePendingToolCallStartLine(entry),
    options,
  );
  (options.crashAfterWrite ?? maybeCrashAfterToolStart)();
}

/** Append the outcome record after the call settled (including failures). */
export async function appendPendingToolCallResult(
  entry: PendingToolCallResult,
  options: PendingToolCallWriteOptions = {},
): Promise<void> {
  await appendPendingToolCallLine(
    serializePendingToolCallResultLine(entry),
    options,
  );
}

async function appendPendingToolCallLine(
  line: string,
  options: PendingToolCallWriteOptions,
): Promise<void> {
  const path = getPendingToolCallsPath();
  mkdirSync(getListenerStateDir(), { recursive: true });
  const payload = `${line}\n`;
  const limit =
    options.maxUnlockedLineBytes ?? PENDING_TOOL_CALLS_MAX_UNLOCKED_LINE_BYTES;
  if (Buffer.byteLength(line, "utf8") <= limit) {
    appendDurably(path, payload);
    return;
  }
  // Only the oversized write takes the cross-process lock (§4.5).
  await withFileLock(`${path}.lock`, async () => appendDurably(path, payload), {
    timeoutMs: options.lockTimeoutMs ?? PENDING_TOOL_CALLS_LOCK_TIMEOUT_MS,
    reapOnlyDeadOwner: true,
  });
}

/** `O_APPEND` + one write + `fsync`: the contract's atomic append (§4.5). */
function appendDurably(path: string, payload: string): void {
  const fd = openSync(path, "a");
  try {
    writeSync(fd, payload);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Tolerant read (§4.5): unparseable rows are counted, not fatal. A read error
 * (not a missing file) makes every call look started, because "deny" is the
 * recoverable mistake and "approve" may run a tool twice.
 */
export function readPendingToolCallEvidence(
  conversationId?: string,
): PendingToolCallEvidence {
  const starts = new Map<string, PendingToolCallStartLine>();
  const results = new Map<string, PendingToolCallResultLine>();
  let badLineCount = 0;
  // A missing file is a readable empty ledger, but it is also "no evidence at
  // all": callers that recover approvals must treat it as unknown, not as
  // "nothing ran" (see `PendingToolCallEvidence.exists`).
  const exists = existsSync(getPendingToolCallsPath());
  try {
    forEachJsonlRow(getPendingToolCallsPath(), (line) => {
      const parsed = parsePendingToolCallLine(line);
      if (!parsed) {
        badLineCount += 1;
        return;
      }
      if (parsed.kind === "start") {
        if (
          conversationId !== undefined &&
          parsed.conversationId !== conversationId
        ) {
          return;
        }
        starts.set(parsed.toolCallId, parsed);
        return;
      }
      results.set(parsed.toolCallId, parsed);
    });
  } catch (error) {
    console.warn(
      `[pending-tool-calls] cannot read ${getPendingToolCallsPath()}; treating every pending call as started: ${describeError(error)}`,
    );
    return {
      starts: new Map(),
      results: new Map(),
      badLineCount: 0,
      unreadable: true,
      exists,
    };
  }
  if (conversationId !== undefined) {
    // Result rows carry no conversation id; keep only ids this conversation
    // demonstrably started (a result can never precede its start in the file).
    for (const toolCallId of [...results.keys()]) {
      if (!starts.has(toolCallId)) results.delete(toolCallId);
    }
  }
  return { starts, results, badLineCount, unreadable: false, exists };
}

/**
 * The three-way recovery split (`docs/51-6` §4.4). Unknown, unreadable or
 * damaged evidence is `started`, i.e. deny: a denied legitimate retry is
 * recoverable, a second execution is not.
 */
export function classifyPendingToolCall(
  evidence: PendingToolCallEvidence,
  toolCallId: string,
): PendingToolCallRecoveryStatus {
  if (evidence.unreadable || evidence.badLineCount > 0) return "started";
  const start = evidence.starts.get(toolCallId);
  const result = evidence.results.get(toolCallId);
  if (start && result) return "completed";
  if (start) return "started";
  // A result row without a start is the denial row the live path writes for a
  // rejected call (§4.4 keys the verdict on the start line); nothing ran, so the
  // normal approval path owns it. A lost start row over an executed call shows
  // up as a damaged line instead and takes the conservative branch above.
  return "unstarted";
}

/** Adapter for the pure policy function in `turn-recovery-policy.ts`. */
export function createPendingToolCallEvidenceLookup(
  evidence: PendingToolCallEvidence,
): PendingToolCallEvidenceLookup {
  return {
    exists: evidence.exists,
    status: (toolCallId) => classifyPendingToolCall(evidence, toolCallId),
    outcome: (toolCallId) => evidence.results.get(toolCallId)?.outcome ?? null,
  };
}

/**
 * The part of an approval decision the ledger needs to record. Both the
 * listener's internal `Decision` and `ApprovalDecision` satisfy it, so the live
 * approval path and the restart-recovery path record the same rows.
 */
export type ToolCallLedgerDecision =
  | {
      type: "approve";
      approval: { toolCallId: string; toolName: string; toolArgs: string };
      reason?: string;
    }
  | {
      type: "deny";
      approval: { toolCallId: string; toolName: string; toolArgs: string };
      reason: string;
    };

/**
 * Record one `start` row per approved call, in batch order, before the batch
 * executes. Returns the first failure instead of throwing so the caller can turn
 * it into a tool error rather than a half-executed batch: after a failure
 * nothing in this batch runs (§4.3).
 */
export async function recordToolCallStarts(params: {
  decisions: Array<Extract<ToolCallLedgerDecision, { type: "approve" }>>;
  conversationId: string;
  agentId: string | undefined;
  runId: string | undefined;
  /** Test seam; production and recovery use the real append. */
  appendStart?: typeof appendPendingToolCallStart;
}): Promise<Error | null> {
  const appendStart = params.appendStart ?? appendPendingToolCallStart;
  for (const decision of params.decisions) {
    try {
      await appendStart({
        runId: params.runId ?? "",
        toolCallId: decision.approval.toolCallId,
        toolName: decision.approval.toolName,
        conversationId: params.conversationId,
        agentId: params.agentId ?? "",
      });
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }
  return null;
}

/**
 * A batch whose start row could not be written never executes. Its approved
 * calls surface as tool errors so the model learns the calls did not run,
 * instead of the turn failing with no explanation.
 */
export function buildUnstartedToolCallResults(
  decisions: ToolCallLedgerDecision[],
  error: Error,
): ApprovalResult[] {
  return decisions.map((decision) =>
    decision.type === "deny"
      ? {
          type: "approval" as const,
          tool_call_id: decision.approval.toolCallId,
          approve: false as const,
          reason: decision.reason,
        }
      : {
          type: "tool" as const,
          tool_call_id: decision.approval.toolCallId,
          tool_return: `Error: tool call was not executed because the harness could not record its start (${error.message}).`,
          status: "error" as const,
        },
  );
}

/** Map each executed call's outcome onto the ledger's `result` row (§4.2). */
export async function recordToolCallResults(params: {
  decisions: ToolCallLedgerDecision[];
  results: ApprovalResult[];
  runId: string | undefined;
  abortSignal: AbortSignal;
  /** Test seam; production and recovery use the real append. */
  appendResult?: typeof appendPendingToolCallResult;
}): Promise<void> {
  const appendResult = params.appendResult ?? appendPendingToolCallResult;
  const resultByToolCallId = new Map(
    params.results.map((result) => [result.tool_call_id, result] as const),
  );
  for (const decision of params.decisions) {
    const outcome: PendingToolCallOutcome =
      decision.type === "deny"
        ? "denied"
        : outcomeFromExecutionResult(
            resultByToolCallId.get(decision.approval.toolCallId),
            params.abortSignal.aborted,
          );
    await appendToolCallResultSafely(appendResult, {
      runId: params.runId ?? "",
      toolCallId: decision.approval.toolCallId,
      outcome,
    });
  }
}

/** Outcomes for a batch that threw or was interrupted mid-flight. */
export async function recordInterruptedToolCallResults(params: {
  decisions: ToolCallLedgerDecision[];
  runId: string | undefined;
  abortSignal: AbortSignal;
  /** Test seam; production and recovery use the real append. */
  appendResult?: typeof appendPendingToolCallResult;
}): Promise<void> {
  const appendResult = params.appendResult ?? appendPendingToolCallResult;
  const approvedOutcome: PendingToolCallOutcome = params.abortSignal.aborted
    ? "cancelled"
    : "error";
  for (const decision of params.decisions) {
    await appendToolCallResultSafely(appendResult, {
      runId: params.runId ?? "",
      toolCallId: decision.approval.toolCallId,
      outcome: decision.type === "deny" ? "denied" : approvedOutcome,
    });
  }
}

function outcomeFromExecutionResult(
  result: ApprovalResult | undefined,
  aborted: boolean,
): PendingToolCallOutcome {
  if (result?.type === "tool" && result.status === "success") return "ok";
  if (aborted) return "cancelled";
  return "error";
}

/**
 * §4.3: a failed result write must not roll back the side effect and must not be
 * hidden — it only reduces the next recovery's precision, which stays deny.
 */
async function appendToolCallResultSafely(
  appendResult: typeof appendPendingToolCallResult,
  entry: PendingToolCallResult,
): Promise<void> {
  try {
    await appendResult(entry);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[pending-tool-calls] could not record result for ${entry.toolCallId}: ${detail}`,
    );
  }
}

/**
 * Drop one conversation's records once the session ended normally (§4.6). The
 * read-rewrite runs under the cross-process lock because it replaces the file;
 * lines the ledger cannot parse are preserved — deleting evidence we do not
 * understand is the same mistake as truncating the file.
 */
export async function forgetPendingToolCalls(
  conversationId: string,
): Promise<void> {
  const path = getPendingToolCallsPath();
  if (!existsSync(path)) return;
  await withFileLock(
    `${path}.lock`,
    async () => {
      const kept: string[] = [];
      const removedToolCallIds = new Set<string>();
      forEachJsonlRow(path, (line) => {
        const parsed = parsePendingToolCallLine(line);
        if (!parsed) {
          kept.push(line);
          return;
        }
        if (parsed.kind === "start") {
          if (parsed.conversationId === conversationId) {
            removedToolCallIds.add(parsed.toolCallId);
            return;
          }
          kept.push(line);
          return;
        }
        if (removedToolCallIds.has(parsed.toolCallId)) return;
        kept.push(line);
      });
      if (removedToolCallIds.size === 0) return;
      writeLinesAtomically(path, kept);
    },
    {
      timeoutMs: PENDING_TOOL_CALLS_LOCK_TIMEOUT_MS,
      reapOnlyDeadOwner: true,
    },
  );
}

function writeLinesAtomically(path: string, lines: string[]): void {
  const temporaryPath = join(
    getListenerStateDir(),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const fd = openSync(temporaryPath, "w");
  try {
    if (lines.length > 0) writeSync(fd, `${lines.join("\n")}\n`);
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

function parsePendingToolCallLine(line: string): PendingToolCallLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.v !== PENDING_TOOL_CALLS_VERSION) return null;
  if (parsed.kind === "start") {
    if (
      // `runId`/`agentId` may legitimately be empty: an approval batch started
      // outside a run (e.g. an approval-recovery continuation before the run id
      // exists) still records intent. They are metadata, not identity — the
      // line is keyed by `toolCallId` and filtered by `conversationId`.
      typeof parsed.runId !== "string" ||
      !isNonEmptyString(parsed.toolCallId) ||
      typeof parsed.toolName !== "string" ||
      typeof parsed.conversationId !== "string" ||
      typeof parsed.agentId !== "string" ||
      typeof parsed.startedAt !== "string"
    ) {
      return null;
    }
    return {
      v: PENDING_TOOL_CALLS_VERSION,
      kind: "start",
      runId: parsed.runId,
      toolCallId: parsed.toolCallId,
      toolName: parsed.toolName,
      conversationId: parsed.conversationId,
      agentId: parsed.agentId,
      startedAt: parsed.startedAt,
    };
  }
  if (parsed.kind === "result") {
    if (
      typeof parsed.runId !== "string" ||
      !isNonEmptyString(parsed.toolCallId) ||
      !isOutcome(parsed.outcome) ||
      typeof parsed.finishedAt !== "string"
    ) {
      return null;
    }
    return {
      v: PENDING_TOOL_CALLS_VERSION,
      kind: "result",
      runId: parsed.runId,
      toolCallId: parsed.toolCallId,
      outcome: parsed.outcome,
      finishedAt: parsed.finishedAt,
    };
  }
  return null;
}

function isOutcome(value: unknown): value is PendingToolCallOutcome {
  return (
    value === "ok" ||
    value === "error" ||
    value === "denied" ||
    value === "cancelled"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function describeError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code) return code;
  return error instanceof Error ? error.message : String(error);
}
