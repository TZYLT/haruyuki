/**
 * The listener's writer for the per-turn usage ledger.
 *
 * One row per finished turn: the wire `usage` shape plus what `UsageStatistics`
 * cannot express — model time, provider cost, request composition — folded in from
 * the turn's `SessionStats` trajectory. Same style as `cron-host.ts`'s
 * `recordPromptUsage`; a module of its own so the mapping is testable without a
 * runtime and the cron gate stays visible where the row is written.
 */
import { SessionStats, type TrajectoryStatsSnapshot } from "@/agent/stats";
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
import { buildTurnUsage, type finishListenerTurn } from "./turn-terminal";

/**
 * The terminal options a turn hands `finishListenerTurn`, minus the ledger sink.
 *
 * A turn owner that centralizes accounting (it holds the stats and buffers) takes
 * this shape and attaches the sink itself; a terminal helper that resolves its own
 * stop reason declares its own ledger factory instead. Every direct call to
 * `finishListenerTurn` still has to supply the required `ledgerUsage`.
 */
export type FinishTurnOptions = Omit<
  Parameters<typeof finishListenerTurn>[2],
  "ledgerUsage"
>;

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

/**
 * Assemble one turn's ledger input.
 *
 * The single construction point for the payload: the turn owner and the recovered
 * terminal paths all hand back the same shape, so a new terminal path cannot
 * invent a row with fields the others do not have. `stats` stays live — the record
 * builder reads its trajectory when the finished transition ends the turn.
 */
export function buildListenerTurnLedgerPayload(
  input: ListenerTurnLedgerPayload,
): ListenerTurnLedgerPayload {
  return {
    agentId: input.agentId ?? null,
    conversationId: input.conversationId,
    model: input.model ?? null,
    stopReason: input.stopReason,
    wallMs: Math.max(0, input.wallMs),
    stats: input.stats,
    usage: input.usage,
  };
}

/**
 * The write `finishListenerTurn` performs once per finished turn.
 *
 * A drop is a debug line, never a turn failure: usage is observability, and the
 * turn that produced it must not fail because its row could not be written.
 */
export function createListenerTurnLedgerSink(
  payload: ListenerTurnLedgerPayload,
): () => void {
  return () => {
    recordListenerTurnUsage(payload).catch((error: unknown) => {
      debugWarn(
        "usage",
        `listener turn usage write failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  };
}

/**
 * Builds the ledger write for one terminal stop reason.
 *
 * Recovery call sites resolve their stop reason internally, so they take the
 * factory rather than a fixed payload. The sink it returns is invoked after the
 * lifecycle's finished transition — the lease remains the exactly-once gate.
 */
export type ListenerTurnLedgerFactory = (
  stopReason: StopReasonType,
) => () => void;

/**
 * The turn's accounting sink for a recovery drain.
 *
 * A recovery stream drains into buffers of its own, so it hands those buffers
 * back instead of folding itself in: the turn's accumulator (and the ledger row
 * it eventually writes) is the one that must see the spend.
 */
export type ListenerTurnUsageRecorder = (
  recoveryBuffers: Buffers,
  result: DrainResult,
) => void;

/** One turn's accounting, shared by its own drain and every recovery round. */
export interface ListenerTurnAccounting {
  /** The turn's trajectory; every drain folds its delta into this. */
  stats: SessionStats;
  /** Builds the single write `finishListenerTurn` performs for a stop reason. */
  ledgerUsage: ListenerTurnLedgerFactory;
  /** The turn's accumulator, handed down to the recovery plumbing. */
  recordRecoveryUsage: ListenerTurnUsageRecorder;
}

/**
 * Assemble the accounting a turn hands to its terminal and recovery paths.
 *
 * Kept here so the turn owners stay thin and every terminal path shares one
 * construction: the turn's trajectory and start clock, the agent/model wall-clock
 * defaults, the wire `usage` shape, and the recovery fold all come from one place.
 * The model is read lazily — the runtime resolves it after setup — and the row is
 * only written after the lifecycle's finished transition.
 */
export function createListenerTurnAccounting(input: {
  agentId: string | null;
  conversationId: string;
  /** Read at write time: the runtime resolves the model after setup. */
  getModel: () => string | null;
  buffers: Buffers;
}): ListenerTurnAccounting {
  // The turn's own totals, for the usage ledger: a session-level accumulator the
  // drain loop folds into and this module writes from once.
  const stats = new SessionStats();
  const startedAtMs = performance.now();
  const { buffers } = input;
  return {
    stats,
    ledgerUsage: (stopReason) =>
      createListenerTurnLedgerSink(
        buildListenerTurnLedgerPayload({
          agentId: input.agentId,
          conversationId: input.conversationId,
          model: input.getModel(),
          stopReason,
          wallMs: performance.now() - startedAtMs,
          stats,
          usage: buildTurnUsage(buffers.usage),
        }),
      ),
    recordRecoveryUsage: (recoveryBuffers, result) =>
      accumulateRecoveryTurnUsage(stats, buffers, recoveryBuffers, result),
  };
}

/**
 * Fold one recovery drain into the turn's totals.
 *
 * `updateUsageFromBuffers` deltas against the turn's *last* snapshot, so a
 * recovery round's own counters (which start at zero) would be dropped whenever
 * the turn's are already ahead. Adding the round's totals to the turn's buffers
 * first makes the existing delta path see exactly this round, and keeps the wire
 * totals `finishListenerTurn` publishes in step with the ledger row.
 */
export function accumulateRecoveryTurnUsage(
  stats: SessionStats,
  turnBuffers: Buffers,
  recoveryBuffers: Buffers,
  result: DrainResult,
): void {
  const source = recoveryBuffers.usage;
  // A round that reported no request has no spend to fold, and starting the
  // trajectory for it would emit the zero row `recordListenerTurnUsage` refuses.
  if (source.stepCount === 0 && !result.usageSteps) return;
  const target = turnBuffers.usage;
  target.promptTokens += source.promptTokens;
  target.completionTokens += source.completionTokens;
  target.totalTokens += source.totalTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  target.reasoningTokens += source.reasoningTokens;
  target.stepCount += source.stepCount;
  // Context occupancy is a snapshot of the last request, not a sum.
  if (source.contextTokens !== undefined) {
    target.contextTokens = source.contextTokens;
  }
  accumulateListenerTurnUsage(stats, turnBuffers, result);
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
