/**
 * The one mapping from a finished turn's trajectory to a usage-ledger row.
 *
 * Lives in `usage/` because two writers need it — the TUI (`cli/app/usage-record.ts`)
 * and the websocket listener (`websocket/listener/turn-usage-record.ts`) — and
 * `usage/` may not import `cli/` or `websocket/`. Fire and forget: a usage record
 * is never worth delaying the next turn or surfacing an error for.
 */
import type { SessionStats, TrajectoryStatsSnapshot } from "@/agent/stats";
import { appendUsageRecord, buildUsageRecord } from "@/usage/ledger";
import {
  consumeScheduledRunContext,
  type ScheduledRunContext,
  type ScheduledRunTurnOutcome,
} from "@/usage/scheduled-run-context";

export interface TurnUsageIdentity {
  agentId: string | null;
  /**
   * Conversation the turn ran in, so a scheduled-run context is consumed by scope
   * rather than by "the one global pending run" (M2 F5/F12).
   */
  conversationId?: string | null;
  /** Model handle the turn actually used, when known. */
  model: string | null;
}

/** How the turn ended, in the vocabulary the scheduled runner waits on. */
export type TurnEndOutcome = "completed" | "failed" | "cancelled" | "timeout";

export interface TurnUsageOptions {
  cancelled?: boolean;
  /** Overrides the outcome derived from `cancelled`. */
  outcome?: TurnEndOutcome;
  /**
   * How long the append may wait for the ledger lock. Omitted, the ledger's own
   * timeout applies; tests pin it to prove a lost lock drops the row.
   */
  lockTimeoutMs?: number;
}

/** Append one ledger record for the turn that just ended. */
export function appendTurnUsageFromSnapshot(
  snapshot: TrajectoryStatsSnapshot,
  identity: TurnUsageIdentity,
  options: TurnUsageOptions = {},
): Promise<boolean> {
  const usage = snapshot.usage;
  const turnOutcome =
    options.outcome ?? (options.cancelled ? "cancelled" : "completed");
  // F-05: consuming is what tags the row and clears the context for the next turn;
  // it is also the scheduled runner's terminal signal, which is why the outcome
  // rides the same call instead of being written afterwards.
  const scheduled = consumeScheduledRunContext({
    outcome: turnOutcome,
    ...(identity.conversationId
      ? { conversationId: identity.conversationId }
      : {}),
  }) as (ScheduledRunContext & { outcome?: ScheduledRunTurnOutcome }) | null;
  const record = buildUsageRecord({
    agentId: identity.agentId ?? "unknown",
    model: identity.model ?? "unknown",
    prompt: usage.promptTokens,
    cachedInput: usage.cachedInputTokens,
    cacheWrite: usage.cacheWriteTokens,
    completion: usage.completionTokens,
    reasoning: usage.reasoningTokens,
    steps: snapshot.usageSteps,
    wallMs: snapshot.wallMs,
    apiMs: snapshot.apiMs,
    contextTokens: usage.contextTokens,
    contextBreakdown: snapshot.contextBreakdown,
    cost: snapshot.cost,
    // F-03 §5.16.2: a turn the user drove is tagged as such, so the Usage page can
    // keep automated spend apart from it. `command` tasks are scheduled too, and
    // the ledger's enum has one bucket for both (Lead's ruling).
    source: scheduled ? "cron" : "interactive",
    ...(scheduled
      ? {
          runId: scheduled.runId,
          // F12: without the outcome the Usage page cannot tell a failed
          // scheduled run from a successful one.
          outcome: scheduled.outcome ?? turnOutcome,
        }
      : {}),
    ...(identity.conversationId ? { sessionId: identity.conversationId } : {}),
    ...(options.cancelled ? { cancelled: true } : {}),
  });
  return appendUsageRecord(
    record,
    options.lockTimeoutMs === undefined
      ? {}
      : { lockTimeoutMs: options.lockTimeoutMs },
  );
}

/**
 * End the turn's trajectory and record it, in that order and once: a cancelled
 * turn must **end** the trajectory, not just read it, or its tokens land in the
 * next turn's record.
 */
export function finishTurnTrajectory(
  stats: SessionStats,
  identity: TurnUsageIdentity,
  options: TurnUsageOptions = {},
): { snapshot: TrajectoryStatsSnapshot | null; wallMs: number } {
  const snapshot = stats.endTrajectory();
  if (snapshot) {
    void appendTurnUsageFromSnapshot(snapshot, identity, options);
  }
  return { snapshot, wallMs: snapshot?.wallMs ?? 0 };
}
