import type { RecallStatus } from "@/reminders/recall-port";
import type { AgentRuntimeScope } from "./runtime-scope";

/**
 * Passive-recall maintenance commands for the app-server protocol.
 *
 * The TUI reaches both operations through `/recall build` and `/recall now`;
 * until now neither had a wire, so a desktop client could toggle the settings
 * (`recall_settings_*`) but could not index the store or ask what a query
 * would retrieve. The shapes here are the structured answer to those two
 * questions, returned instead of the TUI's preformatted lines.
 *
 * Both commands are read-only with respect to conversation content: `build`
 * rewrites derived index sidecars and `now` performs a dry-run search. Neither
 * writes the dedup window, a reminder, or a transcript. A client that stops
 * waiting can simply drop the pending request — there is no cancel wire, and
 * none is needed: `build` re-ingests every conversation on every call, so
 * abandoning one leaves the store usable and the next call safe; `now` is
 * bounded by the recall timeout and leaves no trace.
 *
 * Kept in its own module so the pinned `protocol_v2.ts` only grows by the
 * union entries.
 */

/** One conversation the whole-store pass could not re-index. */
export interface RecallBuildFailureWire {
  /** The conversation directory name, which is its store key. */
  conversationKey: string;
  /** The reason the sidecar could not be written. */
  reason: string;
}

/**
 * The counters a build reports back.
 *
 * A failed directory is not a skipped one: `skipped` means "no transcript to
 * index", `failures` means "there is a transcript and it could not be
 * indexed". The two are kept apart because only the second one is a defect a
 * client should surface as such.
 */
export interface RecallBuildSummary {
  /** Conversations with a transcript in scope. */
  conversations: number;
  /** Sidecars written (or rewritten). */
  indexed: number;
  /** Index records written across those sidecars. */
  records: number;
  /** Conversations skipped because they have no transcript to index. */
  skipped: number;
  /** Conversations whose sidecar could not be written. */
  failures: RecallBuildFailureWire[];
  /** Wall-clock duration of the pass. */
  elapsedMs: number;
  /**
   * The budget ran out before every directory in scope was visited.
   *
   * The counters then describe the visited slice only. The build is not rolled
   * back, and calling `recall_build` again is always safe because every
   * conversation is re-ingested.
   */
  timedOut: boolean;
}

export interface RecallBuildCommand {
  type: "recall_build";
  /** Echoed back in the response for request correlation. */
  request_id: string;
  /** The agent whose conversations to index; the scope is agent-wide. */
  runtime: AgentRuntimeScope;
  /**
   * Wall-clock budget for the whole pass, in milliseconds.
   *
   * `0` or omitted means no budget. The budget stops the pass *between*
   * conversations (indexing one directory is one synchronous unit), so a run
   * that times out has always finished the conversation it was on.
   */
  timeout_ms?: number;
}

export interface RecallBuildResponseMessage {
  type: "recall_build_response";
  request_id: string;
  success: boolean;
  /**
   * `null` only when `success` is false — a backend without a local store, or a
   * read that threw. A build that indexed nothing still answers a summary
   * (`indexed: 0`), because "there is nothing to index yet" is a result, not an
   * error.
   */
  summary: RecallBuildSummary | null;
  error?: string;
}

/** One passage a dry-run search would inject, for display outside the TUI. */
export interface RecallNowPassage {
  /** Which corpus the passage came from. */
  source: "transcript" | "memory";
  /**
   * The same one-line origin label the TUI prints: for a transcript hit
   * `transcript · conversation <key> · message <id> · <timestamp>`, for a
   * memory hit `memory · <path> · lines <start>-<end>`.
   */
  header: string;
  /** The passage text, already truncated to the configured per-entry budget. */
  text: string;
}

export interface RecallNowCommand {
  type: "recall_now";
  /** Echoed back in the response for request correlation. */
  request_id: string;
  /**
   * The agent and conversation the search is scoped to.
   *
   * The conversation is the scope a real turn would have used; the search is a
   * dry run, so it neither reads nor writes that conversation's dedup window.
   */
  runtime: AgentRuntimeScope;
  /** The query text; required and non-empty. */
  query: string;
  /**
   * Override the configured wall-clock budget, in milliseconds.
   *
   * Omitted uses the agent's recall timeout; `0` disables the budget. The
   * branch is a dry run and never fails the turn, so a timeout is reported as
   * `timedOut: true` with whatever was found before the deadline.
   */
  timeout_ms?: number;
}

export interface RecallNowResponseMessage {
  type: "recall_now_response";
  request_id: string;
  success: boolean;
  /**
   * The search's verdict — `injected` for a dry run means "these entries would
   * be injected", `no-match`, `suppressed` (cannot happen on a dry run),
   * `unavailable` (no source could be built) or `failed`. `null` only when
   * `success` is false.
   */
  status: RecallStatus | null;
  /** Empty is a real answer (`no-match`, `failed`); never omitted. */
  passages: RecallNowPassage[];
  /**
   * The budget cut the search short; `passages` is what was found by then.
   *
   * `runRecall` never throws on a source failure — a failed source contributes
   * no passages and a diagnostic line in `reason` — so `success: true` with an
   * empty list is the normal failure shape here.
   */
  timedOut: boolean;
  /** Why the search produced what it did, when the service says so. */
  reason?: string;
  error?: string;
}

export type RecallProtocolCommand = RecallBuildCommand | RecallNowCommand;

export type RecallProtocolResponseMessage =
  | RecallBuildResponseMessage
  | RecallNowResponseMessage;
