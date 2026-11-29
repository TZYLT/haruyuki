/**
 * Schedule types (F-05).
 *
 * Two shapes live here on purpose, and they are not interchangeable:
 *
 * - `CronTask` is the **persisted record** written to `schedules.json`. It keeps
 *   the historical snake_case field names so the existing CRUD facade, the CLI,
 *   the `wake` tool and every existing test keep their meaning; the F-05 fields
 *   are appended on top and defaulted by `cron-store`'s normalizer.
 * - `ScheduleTaskV2` is the **frozen in-memory view** the scheduler core, the
 *   task runners and the TUI consume (camelCase, per the F-05 route §2.3).
 *
 * `cron-store` owns the conversion in both directions. Nothing else may
 * hand-roll it — that is the single seam the three P1 tracks share.
 */

// ── Persisted record (v1 names + v2 fields) ─────────────────────────

export type CronTaskStatus =
  | "active"
  | "paused"
  | "fired"
  | "missed"
  | "cancelled";
export type CancelReason = "conversation_not_found" | "expired";
export type CronRunOutcome = "queued" | "missed" | "failed" | "skipped";
export type CronRunReason =
  | "scheduled_time_matched"
  | "one_off_due"
  | "scheduler_inactive"
  | "started_too_late"
  | "queue_full"
  | "runtime_unavailable"
  | "task_cancelled"
  | "invalid_cron"
  | "scheduler_error";

export interface SchedulerOwner {
  pid: number;
  token: string;
  started_at: string; // ISO
  process_start_ticks?: string | null;
  boot_id?: string | null;
}

export type CronSchedulerScope = "all" | "cloud" | "local";

export interface CronTask {
  // Identity
  id: string;
  agent_id: string;
  /**
   * Conversation target for scheduled fires.
   * - "default" (default): enqueue into the agent's default conversation
   * - "new": create a fresh conversation for every fire
   * - any other string: enqueue into that existing conversation id
   */
  conversation_id: string;

  // Metadata
  name: string;
  description: string;

  // Schedule
  cron: string;
  timezone: string; // IANA
  recurring: boolean;

  // Content
  prompt: string;

  // Lifecycle
  status: CronTaskStatus;
  created_at: string; // ISO
  expires_at: string | null; // null for all tasks now (no auto-expiry)
  last_fired_at: string | null;
  fire_count: number;
  cancel_reason: CancelReason | null;
  jitter_offset_ms: number;

  // Last run outcome summary (for table/status display without reading logs)
  last_run_at: string | null;
  last_run_outcome: CronRunOutcome | null;
  last_run_reason: CronRunReason | null;
  last_run_error: string | null;
  /**
   * F-05 terminal outcome, kept beside the legacy enum because `CronRunOutcome`
   * cannot express `success` / `timeout` / `cancelled`. The frozen view's
   * `lastOutcome` round-trips through this field (F-18).
   */
  last_outcome_v2?: RunOutcome | null;
  /** F-05 terminal reason for `last_outcome_v2`; free-form by design. */
  last_run_reason_v2?: string | null;
  last_missed_at: string | null;
  missed_count: number;
  failed_count: number;

  // One-shot specific
  scheduled_for: string | null; // ISO UTC
  fired_at: string | null;
  missed_at: string | null;

  // ── F-05 fields (added by the v2 store; all optional in the record) ──
  /** `prompt` (default) or `command`. */
  type?: TaskType;
  /** Command string for `command` tasks; mirrors `prompt` for `prompt` tasks. */
  payload?: string;
  /** Resolved target; derived from `conversation_id` when absent. */
  target?: TaskTarget;
  /** Execution permission tier (Q-50). Default `unrestricted` (Q-53). */
  permission?: PermissionTier;
  /** Retry the most recent missed occurrence (Q-11). Default false. */
  catch_up?: boolean;
  /** Per-run timeout in minutes; `0` means unlimited (Q-26). Default 30. */
  timeout_minutes?: number;
  /** How long to wait for a busy target conversation (Q-25). Default 10. */
  wait_minutes?: number;
  /** Task-level execution lease (§5.6). Empty when not running. */
  lease?: TaskLease | null;
  /** Last consumed occurrence — the de-dup key (R-5.4.2, R-5.5.2). */
  last_consumed_occurrence?: string | null;
  /** Consecutive F1/F2 failures; F3 does not count (R-5.9.3). */
  consecutive_failures?: number;
  /** Why the task is paused; null while it is not (R-5.5.2). */
  paused_reason?: "manual" | "auto_failures" | null;
}

// ── CRUD input/result (export surface of `cron-file`) ───────────────

export interface AddTaskInput {
  agent_id: string;
  /**
   * Conversation target for scheduled fires.
   * - omitted/"new": fresh conversation per fire
   * - "default": agent default conversation
   * - any other string: existing conversation id
   */
  conversation_id?: string;
  name: string;
  description: string;
  cron: string;
  timezone?: string;
  recurring: boolean;
  prompt: string;
  scheduled_for?: Date; // for one-shots

  // ── F-05 v2 fields (all optional: omitted values fall back to the defaults
  // the store's normalizer already applies, so existing callers are unchanged) ──
  /**
   * `prompt` (default) or `command` (R-5.5.1). A `command` task passes `payload`
   * through verbatim to the whitelisted command.
   */
  type?: TaskType;
  /** Command string for `command` tasks; defaults to `prompt`. */
  payload?: string;
  /** Explicit target (R-5.5.5). Derived from `conversation_id` when omitted. */
  target?: TaskTarget;
  /** Execution permission tier (Q-50). Default `unrestricted` (Q-53). */
  permission?: PermissionTier;
  /** Retry the most recent missed occurrence (Q-11). Default false. */
  catch_up?: boolean;
  /** Per-run timeout in minutes; `0` means unlimited (Q-26). Default 30. */
  timeout_minutes?: number;
  /** How long to wait for a busy target conversation (Q-25). Default 10. */
  wait_minutes?: number;
}

export interface AddTaskResult {
  task: CronTask;
  warning?: string;
}

// ── Frozen F-05 interface (M0 freeze; changes go through the Lead) ──

/** Execution permission tier (Q-50). Maps onto the existing `PermissionMode`. */
export type PermissionTier = "standard" | "acceptEdits" | "unrestricted";

/**
 * What a due occurrence runs.
 *
 * `dream` (F-06) is not a prompt and not a scheduled command: the scheduler
 * only decides *whether* it should run, and a host that implements
 * `runDream` hands it to the short-lived `haruyuki dream run --task` child.
 * Dispatch must never fall through to the prompt runner for it (route C-13).
 */
export type TaskType = "prompt" | "command" | "dream";

export type RunOutcome =
  | "success"
  | "failed"
  | "skipped"
  | "timeout"
  | "cancelled";

/** F1 = pre-start failure, F2 = mid-run failure, null = not counted. */
export type FailureClass = "F1" | "F2" | null;

export type TaskTarget =
  | { kind: "new"; hidden: boolean }
  | { kind: "existing"; conversation_id: string }; // must be non-hidden

export interface TaskLease {
  runId: string;
  host: "long-lived" | "short-lived";
  pid: number;
  token: string;
  /**
   * Scheduled occurrence this run claimed (null for manual runs). Recovery
   * consumes it, so a crashed run's occurrence is never replayed (P0-4).
   */
  occurrence: string | null;
  startedAt: string;
  heartbeatAt: string;
  expiresAt: string;
  /**
   * Process identity (R-5.6.1): a reused PID must not make a dead lease holder
   * look alive. Same fields the scheduler lease already persists.
   */
  process_start_ticks?: string | null;
  boot_id?: string | null;
}

export interface ScheduleTaskV2 {
  id: string;
  agentId: string;
  name: string;
  description: string;
  type: TaskType;
  target: TaskTarget;
  payload: string;
  cron: string;
  timezone: string;
  recurring: boolean;
  scheduledFor: string | null;
  catchUp: boolean;
  permission: PermissionTier;
  timeoutMinutes: number;
  waitMinutes: number;
  status: CronTaskStatus;
  pausedReason: "manual" | "auto_failures" | null;
  createdAt: string;
  lastFiredAt: string | null;
  fireCount: number;
  lastRunAt: string | null;
  lastOutcome: RunOutcome | null;
  lastReason: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  missedCount: number;
  failedCount: number;
  lastConsumedOccurrence: string | null;
  lease: TaskLease | null;
  jitterOffsetMs: number;
  firedAt: string | null;
  missedAt: string | null;
}

// ── Signal sources ─────────────────────────────────────────────────

export interface DueOccurrence {
  taskId: string;
  occurrence: string;
  intendedAt: string;
  /**
   * Scheduled slots between the last consumed occurrence and this one (1 when
   * this is the only pending slot). `missed_count` accumulates this, so it means
   * "missed slots", not "times we skipped a run" (R-5.10.2, Lead ruling).
   */
  missedCycles?: number;
  /** True when `missedCycles` hit the source's enumeration cap (M1 #16). */
  missedTruncated?: boolean;
}

/** One evaluation pass of a signal source: occurrences plus its new cursor. */
export interface SignalEvaluation {
  occurrences: DueOccurrence[];
  /** Source-level cursor; `null`/`undefined` means "unchanged" (R-5.4.1/2/4). */
  nextCursor?: string | null;
}

/** Per-signal-source cursor, persisted alongside the tasks. */
export interface SignalState {
  /** signal source id → opaque cursor owned by that source. */
  cursor: Record<string, string>;
}

export interface SignalSource {
  id: string;
  evaluate(input: {
    now: Date;
    tasks: ScheduleTaskV2[];
    state: SignalState;
  }): SignalEvaluation;
  nextDueAt(input: { now: Date; tasks: ScheduleTaskV2[] }): Date | null;
}

// ── Host seam ──────────────────────────────────────────────────────

/** The only seam between the scheduler core and a host (M1↔M2). */
export interface TaskRunnerPort {
  host: "long-lived" | "short-lived";
  /**
   * False when this host cannot execute the task's target (e.g. the TUI only
   * mounts one conversation). The core then defers the occurrence — it claims
   * no lease, consumes nothing and records no failure — and reports the task id
   * so the host can delegate the run to a short-lived child process (P1-2).
   */
  canRun?(task: ScheduleTaskV2): boolean;
  run(input: {
    task: ScheduleTaskV2;
    runId: string;
    occurrence: string;
    signal: AbortSignal;
  }): Promise<{
    outcome: RunOutcome;
    conversationId?: string;
    error?: string;
  }>;
  cancel(runId: string): void;
  /**
   * Dream runs (F-06 Q-47): the scheduler core knows a task is due but not what
   * a dream is. A host that supports dreams implements this seam by handing the
   * run to a short-lived `haruyuki dream run --task <id>` child and returning
   * immediately, so a 45-minute run cannot block the tick or mark other tasks
   * `missed`. Scheduling is otherwise unchanged — this method is optional, and
   * a host without it makes the dream task fail F1 rather than fall through to
   * the prompt runner.
   *
   * Frozen at M0 (route §2.3). The route calls this `ScheduledTaskHostPort`;
   * the source name is `TaskRunnerPort` and the source is authoritative
   * (route appendix B).
   */
  runDream?(input: {
    task: ScheduleTaskV2;
    runId: string;
    occurrence: string;
    signal: AbortSignal;
  }): Promise<{ outcome: RunOutcome; error?: string }>;
}

export interface AutostartStatus {
  registered: boolean;
  platform: "win32" | "darwin" | "linux";
  method: "schtasks" | "launchd" | "systemd-user" | "crontab" | null;
  launcherPath?: string;
  /**
   * True when the OS entry references a launcher other than the one this build
   * expects (HARUYUKI_HOME or install path changed), so the panel should offer
   * re-registration (M4 #11).
   */
  stale?: boolean;
  /** Launcher path the existing OS entry actually references; unset if unknown. */
  registeredLauncherPath?: string;
  error?: string;
}

// ── Persisted file shape ───────────────────────────────────────────

/**
 * Bumped 2 → 3 for F-06 (Q-48): a v2 build that reads a v3 file refuses the
 * whole store instead of treating a `dream` task as a prompt task and running
 * it unattended. The record shape is unchanged, so no data migration is
 * needed — the read gate accepts older versions and the next write stamps the
 * current one.
 */
export const SCHEDULE_FILE_VERSION = 3;

export interface ScheduleFileData {
  version: typeof SCHEDULE_FILE_VERSION;
  scheduler_owner: SchedulerOwner | null;
  scheduler_owners: Partial<
    Record<Exclude<CronSchedulerScope, "all">, SchedulerOwner>
  >;
  signal_state: SignalState;
  tasks: CronTask[];
}

// ── Defaults ───────────────────────────────────────────────────────

/** Legacy and `wake`-created tasks keep the old behaviour (Q-53). */
export const DEFAULT_PERMISSION_TIER: PermissionTier = "unrestricted";

/**
 * The tier a scheduled run executes with when its own tier is unknown.
 *
 * Creation defaults stay `DEFAULT_PERMISSION_TIER` (`unrestricted`): a *new*
 * task the user asked for. A record we cannot parse, or a dequeued item whose
 * owning run is gone, is different — it must not fail open to the most
 * permissive tier, so it runs as `standard` (the least-privileged tier that can
 * still do the work).
 */
export const FAIL_CLOSED_PERMISSION_TIER: PermissionTier = "standard";

/** R-5.5.2 default, `0` means unlimited. */
export const DEFAULT_TIMEOUT_MINUTES = 30;
/** R-5.7.3 default wait for a busy target conversation. */
export const DEFAULT_WAIT_MINUTES = 10;
/** Task lease heartbeat / expiry (R-5.6.1). */
export const TASK_LEASE_HEARTBEAT_MS = 30_000;
export const TASK_LEASE_TTL_MS = 90_000;
