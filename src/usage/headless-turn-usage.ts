/**
 * Headless's writer for the per-turn usage ledger.
 *
 * Bidirectional (REPL) mode records each user turn here. Headless is its own
 * process: the TUI's writer (`cli/app/usage-record.ts`) never sees its turns and
 * the listener's writer (`websocket/listener/turn-usage-record.ts`) belongs to a
 * different runtime, so without this call a stream-json session spends tokens
 * that no ledger row accounts for.
 *
 * Three gates keep it to at most one row:
 *
 * - **A tagged automated child writes nothing.** The parent sets
 *   `HARUYUKI_USAGE_SOURCE` / `HARUYUKI_USAGE_RUN_ID` when it launches a
 *   reflection, a dream or a scheduled run, and that child's turn writer
 *   (`recordAutomatedTurnUsage`) records the spend with the run's id and
 *   outcome. An interactive row here as well would bill the same tokens twice
 *   and show a user turn that never happened.
 * - **A turn the scheduler owns writes nothing.** A pending scheduled-run
 *   context for this conversation means the run's own writer (`cron-host.ts`)
 *   bills that turn with the run id its runner waits on; a second row here would
 *   double-count it. Same gate, same reason as the listener's writer.
 * - **A dropped row never fails the turn.** The append shares the ledger lock and
 *   gives up after its bounded wait; the reason is a debug line, not a throw.
 *
 * The turn's own counters are read from the drained stream's buffer, declared
 * structurally because `usage/` may not import `cli/` (the layer map), and the
 * caller passes the same buffer the automated writer already read.
 */
import { readAutomatedUsageTag } from "@/usage/automated";
import { appendUsageRecord, buildUsageRecord } from "@/usage/ledger";
import { peekScheduledRunContext } from "@/usage/scheduled-run-context";
import { debugLog, debugWarn } from "@/utils/debug";

/**
 * What a headless turn spent, in the shape `createBuffers().usage` already has.
 *
 * Structural on purpose: `Buffers` lives in `cli/helpers/accumulator`, which
 * this layer may not import, and every field read here is a plain counter.
 */
export interface HeadlessTurnUsageBuffers {
  usage: {
    promptTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    /** Model requests the backend reported; `0` when it reported none. */
    stepCount: number;
    contextTokens?: number;
  };
}

export interface HeadlessTurnUsageInput {
  /** Defaults to `process.env`; injectable so a test can prove the tag gate. */
  env?: NodeJS.ProcessEnv;
  agentId: string;
  /** The conversation the turn ran in. */
  conversationId: string;
  /** Model handle the turn used; `null`/empty is recorded as `"unknown"`. */
  model: string | null;
  /** Wall clock of the turn. */
  wallMs: number;
  /**
   * API time the turn spent. Bidirectional mode does not break it out of the
   * stream, so the default is `0` rather than an invented number.
   */
  apiMs?: number;
  /** The user stopped the turn before it finished. */
  cancelled?: boolean;
  buffers: HeadlessTurnUsageBuffers;
}

/**
 * Record one finished headless turn, unless this process is an automated child.
 *
 * Returns `true` when a row was appended and `false` when nothing was written
 * (an automated child, or a dropped row). The caller has no action either way: a
 * ledger write must not change what the turn reports.
 */
export async function recordHeadlessTurnUsage(
  input: HeadlessTurnUsageInput,
): Promise<boolean> {
  // The automated child's own writer owns its row, and it reads this same tag —
  // so the two calls split the turn instead of duplicating it.
  if (readAutomatedUsageTag(input.env)) return false;
  // The scheduler's own writer bills this turn, so nothing is appended here.
  if (peekScheduledRunContext(input.conversationId)) return false;
  const usage = input.buffers.usage;
  try {
    const written = await appendUsageRecord(
      buildUsageRecord({
        agentId: input.agentId.trim() || "unknown",
        model: input.model?.trim() || "unknown",
        prompt: usage.promptTokens,
        cachedInput: usage.cachedInputTokens,
        cacheWrite: usage.cacheWriteTokens,
        completion: usage.completionTokens,
        reasoning: usage.reasoningTokens,
        // The local path never sends `step_count` chunks, so this is a floor;
        // the same rule `SessionStats.getSnapshot` applies to its own answer.
        steps: Math.max(0, usage.stepCount),
        wallMs: Math.max(0, Math.round(input.wallMs)),
        apiMs: Math.max(0, Math.round(input.apiMs ?? 0)),
        // The user drove this turn; an automated child never reaches here.
        source: "interactive",
        sessionId: input.conversationId,
        // An interactive turn says "the user stopped me" with `cancelled`;
        // `outcome` is the automated-run field (see `UsageRecord.outcome`).
        ...(input.cancelled ? { cancelled: true } : {}),
        ...(usage.contextTokens !== undefined
          ? { contextTokens: usage.contextTokens }
          : {}),
      }),
    );
    // A dropped row (lock timeout, unwritable file) is an allowed outcome, but
    // silence is what made missing spend invisible before: name the lost turn.
    if (!written) {
      debugLog(
        "usage",
        `dropped headless usage row: session=${input.conversationId}`,
      );
    }
    return written;
  } catch (error) {
    debugWarn(
      "usage",
      `failed to record headless usage: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}
