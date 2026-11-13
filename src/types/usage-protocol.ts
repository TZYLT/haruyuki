import type { UsageOutcome } from "@/usage/ledger";
import type { UsageCost } from "@/utils/usage-cost";

/**
 * Read-only usage aggregation for app-server clients (M5-A).
 *
 * F-06 §5.2 gives the hidden-session groups a cost column; the TUI reads the
 * ledger directly, a desktop cannot. This command exposes the same numbers
 * without a write path: the listener only reads `usage/ledger`.
 */

/** One aggregate bucket, mirroring `UsageTotals` on the ledger. */
export interface UsageAggregateTotals {
  /** Ledger rows folded in; `0` means "no row", so a client renders `—`. */
  turns: number;
  prompt: number;
  cachedInput: number;
  cacheWrite: number;
  completion: number;
  reasoning: number;
  steps: number;
  wallMs: number;
  apiMs: number;
  cost: UsageCost;
}

/**
 * One hour's slice, shaped for the wire.
 *
 * `tsHour` is the ledger's own hour key, `YYYY-MM-DDTHH`, built from local-time
 * getters (`usageHourKey` in `@/usage/ledger`) — it carries **no** UTC offset, so
 * a client in another time zone cannot place it on an absolute axis without
 * knowing the writing process's zone. Nothing here re-derives the key: it is the
 * ledger's own resolution, the finest the file has.
 *
 * Buckets are sparse. The ledger only creates a bucket for an hour that has a
 * row, so an hour with no usage is **absent** rather than a zero-filled entry:
 * the series is not equally spaced and a client must key off `tsHour`, never off
 * the array index.
 */
export interface UsageAggregateBucket extends UsageAggregateTotals {
  /** Local hour the bucket covers, `YYYY-MM-DDTHH`; no offset is encoded. */
  tsHour: string;
}

/** One run's slice, keyed by the ledger's `runId`. */
export interface UsageAggregateRun {
  runId: string;
  totals: UsageAggregateTotals;
  /** Distinct outcomes recorded for the run; empty when it has no row. */
  outcomes: UsageOutcome[];
}

export interface UsageAggregateCommand {
  type: "usage_aggregate";
  request_id: string;
  /** Required: usage is always read inside one agent's ledger. */
  agent_id: string;
  /** Optional narrowing; `run_id` wins when both are present. */
  run_id?: string;
  session_id?: string;
  /** Inclusive ISO time bounds; omitted = the ledger's own retention window. */
  from?: string;
  to?: string;
}
export interface UsageAggregateResponseMessage {
  type: "usage_aggregate_response";
  request_id: string;
  success: boolean;
  /** Totals over every row that matched the filters (not just `runs`). */
  totals: UsageAggregateTotals;
  /** Per-run buckets; empty when no filter names runs. */
  runs: UsageAggregateRun[];
  /**
   * Per-hour buckets, ascending by `tsHour`; always sent, `[]` when nothing
   * matched. Additive: a client that ignores this field still sees `totals`.
   *
   * `tsHour` is local time with no offset and the series is sparse — see
   * `UsageAggregateBucket`. `sum(buckets[].turns)` is `totals.turns` by
   * construction: both are folded from the same `matched` rows.
   */
  buckets?: UsageAggregateBucket[];
  error?: string;
}
