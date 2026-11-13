/**
 * The TUI's entry point to the usage ledger.
 *
 * The mapping moved to `@/usage/turn-usage` so the websocket listener can write
 * the same row without importing `cli/`; this module stays as the TUI's import
 * site and re-exports the walk under the names its callers already use.
 */
export {
  appendTurnUsageFromSnapshot as appendTurnUsageRecord,
  finishTurnTrajectory,
  type TurnEndOutcome,
  type TurnUsageIdentity,
  type TurnUsageOptions,
} from "@/usage/turn-usage";
