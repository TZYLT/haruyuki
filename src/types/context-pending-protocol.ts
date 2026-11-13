/**
 * P-02 `context_pending` — the prefix-freeze pending report over the app-server
 * protocol (M1, B-04a).
 *
 * Kept in its own module so the pinned `protocol_v2.ts` only grows by the union
 * entries (B-08 does that wiring). The shapes are additive and local-first: a
 * hosted backend has no client-side frozen prefix to compare against.
 *
 * Two properties are deliberate:
 *
 * 1. **Everything is an explicit projection.** `ContextPendingReport`
 *    (src/backend/local/prefix-freeze.ts:243) is an in-process, camelCase
 *    report. It is never sent as-is: {@link ContextPendingWire} names each
 *    field in snake_case, so a forgotten field is a TypeScript error instead of
 *    a silent leak of the next internal field onto the wire (§7.4).
 * 2. **`full_diff` is bounded.** A memory repository diff can be megabytes; the
 *    wire caps it at {@link CONTEXT_PENDING_FULL_DIFF_MAX_BYTES} and says so in
 *    `memory.full_diff_truncated` plus `memory.full_diff_bytes`, so a client
 *    renders "truncated" instead of pretending it received the whole diff.
 */

/**
 * Cap on the `full_diff` string the wire carries (256 KiB). The cap counts the
 * whole emitted string, including {@link CONTEXT_PENDING_TRUNCATION_MARKER}.
 */
export const CONTEXT_PENDING_FULL_DIFF_MAX_BYTES = 256 * 1024;

/**
 * Appended to a `full_diff` that was cut at the cap. ASCII on purpose: it is
 * counted in bytes and must not itself change size between platforms.
 */
export const CONTEXT_PENDING_TRUNCATION_MARKER = "\n... [diff truncated]";

/**
 * The model half of the report.
 *
 * Reused verbatim by P-03 (B-05a), where an `update_model` response carries
 * `pending.model`: a model switch inside a frozen conversation is only
 * *registered* until the next application point, and both commands must say so
 * with the same field names.
 */
export interface ContextPendingWireModel {
  /** Model the frozen prefix was compiled with; absent before the first freeze. */
  applied?: string;
  /** Model the agent is set to now; absent when the agent record has none. */
  live?: string;
  /** `applied !== live`, both known. A pending switch is `true` here. */
  changed: boolean;
}

/**
 * The P-03 block an `update_model` response carries (B-05a).
 *
 * Same vocabulary as {@link ContextPendingWireModel}, so a client reads one set
 * of field names across `context_pending` and `update_model`. Declared here —
 * not in `commands/model-toolset.ts` — because `protocol_v2.ts` hangs it on
 * `UpdateModelResponseMessage.pending`; a shape defined under `commands/` would
 * make the contract import a listener module. Absent (never
 * `has_pending: false`) when there is no frozen prefix to apply the switch to.
 */
export type ModelUpdatePendingWire = {
  has_pending: boolean;
  model?: ContextPendingWireModel;
  model_settings_changed?: boolean;
};

/** The memory-repository half: what is committed but not yet applied. */
export interface ContextPendingMemoryWire {
  /** Revision the frozen prefix was compiled at. */
  applied_revision?: string;
  /** Current `HEAD` of the memory repo. */
  committed_revision?: string;
  /**
   * Whether the committed revision could be read at all. `false` means the
   * delta is UNKNOWN (missing/unreadable repo), not empty — a client must not
   * render "nothing pending" for it. Absent means memory is not in play.
   */
  reachable?: boolean;
  /** `git log --oneline <applied>..<committed>`, newest first. */
  unapplied_commits: string[];
  /** `git diff --stat` over the same range. */
  diff_stat: string;
  /**
   * Full `git diff` over the range; only on `full: true`, and capped at
   * {@link CONTEXT_PENDING_FULL_DIFF_MAX_BYTES}.
   */
  full_diff?: string;
  /** `true` when `full_diff` was cut at the cap. Absent on a short diff. */
  full_diff_truncated?: boolean;
  /** Untruncated byte length of the diff; present only when truncated. */
  full_diff_bytes?: number;
}

/** The tool-declaration half of the report. */
export interface ContextPendingToolsWire {
  /** Canonical JSON of the frozen declaration set, when one was frozen. */
  applied?: string;
  /** Canonical JSON of the live declaration set observed at the last turn. */
  observed?: string;
  /** Names only in the live set. */
  added: string[];
  /** Names only in the frozen set. */
  removed: string[];
  /** Whether the two declaration sets differ. */
  changed: boolean;
}

/**
 * The whole pending report, snake_case, 9 top-level fields.
 *
 * `has_pending` covers memory, system, skills, tools, model and model settings;
 * `dirty` deliberately does not (uncommitted memory edits are not registered
 * until committed).
 */
export interface ContextPendingWire {
  /** Whether this conversation has a frozen prefix snapshot at all. */
  has_snapshot: boolean;
  memory: ContextPendingMemoryWire;
  /** `agent.system` differs from the frozen template hash. */
  system_changed: boolean;
  /** The skills block differs from the frozen one. */
  skills_changed: boolean;
  tools: ContextPendingToolsWire;
  model: ContextPendingWireModel;
  /** Sampling/model settings differ from the frozen canonical JSON. */
  model_settings_changed: boolean;
  /** Uncommitted memory working-tree changes (not applied until committed). */
  dirty: boolean;
  /** Any of the six registered changes above is pending. */
  has_pending: boolean;
}

/**
 * `context_pending`: read the pending prefix changes for one conversation.
 *
 * Read-only — it never rewrites the frozen prefix and never creates a
 * conversation. `agent_id` is required because the report is read from that
 * agent's memory repository; omitting it would have the listener guess, and a
 * wrong guess reports the wrong repository rather than failing.
 */
export interface ContextPendingCommand {
  type: "context_pending";
  request_id: string;
  conversation_id: string;
  agent_id: string;
  /** Forwarded to the backend; `true` asks for the capped full diff. */
  full?: boolean;
}
export interface ContextPendingResponseMessage {
  type: "context_pending_response";
  request_id: string;
  success: boolean;
  /** `null` whenever `success` is false: an unknown report is never "clean". */
  report: ContextPendingWire | null;
  error?: string;
}
