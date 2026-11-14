/**
 * The listener's writer for the per-turn usage ledger.
 *
 * One row per finished turn: the wire `usage` shape plus what `UsageStatistics`
 * cannot express — model time, provider cost, request composition — folded in from
 * the turn's `SessionStats` trajectory. Same style as `cron-host.ts`'s
 * `recordPromptUsage`; a module of its own so the mapping is testable without a
 * runtime and the cron gate stays visible where the row is written.
 */
import type { SessionStats, TrajectoryStatsSnapshot } from "@/agent/stats";
import type { Buffers } from "@/cli/helpers/accumulator";
import type { DrainResult } from "@/cli/helpers/stream";
import type { UsageStatistics } from "@/types/protocol";
import type { StopReasonType } from "@/types/protocol_v2";
import {
  appendUsageRecord,
  buildUsageRecord,
  type UsageRecord,
} from "@/usage/ledger";
import { peekScheduledRunContext } from "@/usage/scheduled-run-context";
import { debugLog, debugWarn } from "@/utils/debug";
import { isZeroUsageCost } from "@/utils/usage-cost";

/**
 * Fold one drained stream into the turn's trajectory.
 *
 * `turn.ts` calls this from the loop's single `drained.result` read, so every
 * stream of the turn (a retry starts a new one) is summed exactly once.
 */
export function accumulateListenerTurnUsage(
  stats: SessionStats,
  buffers: Buffers,
  result: DrainResult,
): void {
  stats.accumulateTrajectory({
    apiDurationMs: result.apiDurationMs,
    usageDelta: stats.updateUsageFromBuffers(buffers),
    usageCost: result.usageCost,
    usageSteps: result.usageSteps,
    usageContext: result.contextComposition,
  });
}

/**
 * What a turn hands `finishListenerTurn`; the payload is built unconditionally,
 * but only a finished transition writes it, so a stale finalizer writes nothing.
 */
export interface ListenerTurnLedgerPayload {
  agentId: string | null;
  conversationId: string;
  /** Model handle the turn used, when the runtime resolved one. */
  model: string | null;
  stopReason: StopReasonType;
  /** Wall clock of the turn; the trajectory only times its API segments. */
  wallMs: number;
  stats: SessionStats;
  /** Turn totals in the wire shape: tokens plus the backend's step count. */
  usage: UsageStatistics;
}

export interface ListenerTurnUsageInput
  extends Omit<ListenerTurnLedgerPayload, "stats"> {
  snapshot: TrajectoryStatsSnapshot | null;
}

/** Map a finished listener turn onto one ledger record. */
export function buildListenerTurnUsageRecord(
  input: ListenerTurnUsageInput,
): UsageRecord {
  const { usage, snapshot } = input;
  return buildUsageRecord({
    agentId: input.agentId ?? "unknown",
    model: input.model ?? "unknown",
    prompt: usage.prompt_tokens ?? 0,
    cachedInput: usage.cached_input_tokens ?? 0,
    cacheWrite: usage.cache_write_tokens ?? 0,
    completion: usage.completion_tokens ?? 0,
    reasoning: usage.reasoning_tokens ?? 0,
    // The local path reports one `step_count` per completed provider step, but a
    // stream can end before its final chunk lands; the session's own count is the
    // floor — the same rule `SessionStats.getSnapshot` applies to its own answer.
    steps: Math.max(usage.step_count ?? 0, snapshot?.usageSteps ?? 0),
    wallMs: Math.max(0, Math.round(input.wallMs)),
    apiMs: Math.max(0, Math.round(snapshot?.apiMs ?? 0)),
    source: "interactive",
    sessionId: input.conversationId,
    ...(typeof usage.context_tokens === "number"
      ? { contextTokens: usage.context_tokens }
      : {}),
    ...(snapshot?.contextBreakdown
      ? { contextBreakdown: snapshot.contextBreakdown }
      : {}),
    ...(snapshot && !isZeroUsageCost(snapshot.cost)
      ? { cost: snapshot.cost }
      : {}),
    // Interactive turns say "the user stopped me" here; `outcome` is the
    // automated-run field.
    ...(input.stopReason === "cancelled" ? { cancelled: true } : {}),
  });
}

/**
 * End the turn's trajectory and append its row. A drop never fails the turn: the
 * reason is only ever a debug line.
 */
export function recordListenerTurnUsage(
  payload: ListenerTurnLedgerPayload,
): Promise<boolean> {
  const snapshot = payload.stats.endTrajectory();
  // No stream drained in this invocation: there is no spend to record, and a zero
  // row would only teach the aggregation that something ran.
  if (!snapshot) return Promise.resolve(false);
  // A scheduled prompt's spend is already recorded once by `cron-host.ts` with the
  // run id its runner waits on; a pending context for this conversation means this
  // turn *is* that run, so writing again would bill it twice. B-01b's tag gate
  // covers the remaining automated paths.
  if (peekScheduledRunContext(payload.conversationId)) {
    debugLog(
      "usage",
      `listener turn not recorded: a scheduled run owns conversation ${payload.conversationId}`,
    );
    return Promise.resolve(false);
  }
  try {
    return appendUsageRecord(
      buildListenerTurnUsageRecord({ ...payload, snapshot }),
    ).then((written) => {
      // A dropped row (lock timeout, unwritable file) is an allowed outcome, but
      // silence is what made missing spend invisible before: name the lost turn.
      if (!written) {
        debugLog(
          "usage",
          `dropped listener usage row: conversation=${payload.conversationId}`,
        );
      }
      return written;
    });
  } catch (error) {
    debugWarn(
      "usage",
      `failed to record listener usage: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return Promise.resolve(false);
  }
}
