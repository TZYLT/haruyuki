/**
 * A scheduled prompt run's permission tier, carried per turn instead of per
 * conversation.
 *
 * Why this module exists: the listener used to install a task's tier by
 * mutating `permissionModeByConversation` for its whole run and restoring it
 * afterwards (`cron-host.ts`). That state is also the user's preference, so the
 * install was visible to `device_status`, the turn cleanup could prune or
 * persist it as if the user had chosen it, and compare-and-restore could not
 * tell the user's write from the run's own. The TUI already carries the
 * tier as a turn-level value (`cli/app/scheduled-turn-permission.ts`); this is
 * the listener half of the same contract.
 *
 * Three things live here:
 *
 * - **The run registry.** A run registers its tier before it enqueues and
 *   clears it in `finally`. While registered, the conversation is *locked*: the
 *   status projection reports `permission_mode_locked`, and both tier write
 *   entry points refuse a change. A run genuinely owns the conversation's
 *   permission tier for that window, so the refusal is the honest answer rather
 *   than a silent overwrite.
 * - **The per-turn handoff.** At dequeue the batch that carries the run's queue
 *   item is bound to a *detached* `ConversationPermissionModeState`; the turn
 *   takes it when it starts. Nothing is written to the shared conversation map,
 *   so the user's preference survives replay, cancellation and completion.
 * - **The active-turn read.** In-turn consumers that build a tool context
 *   (`send.ts` pre-stream recovery, `recovery.ts` approval recovery) must
 *   classify with the same state the turn does; `getTurnPermissionState` is that
 *   single read. Without it they would consult the user's preference and a
 *   recovered approval inside a scheduled turn could run at a wider tier and
 *   ask for an approval nobody is there to answer.
 *
 * Rules stay read-only: this module carries a tier, never a rule.
 */

import { FAIL_CLOSED_PERMISSION_TIER } from "@/cron/cron-types";
import type { PermissionMode } from "@/permissions/mode";
import type { DequeuedBatch } from "@/queue/queue-runtime";
import {
  type ConversationPermissionModeState,
  getOrCreateConversationPermissionModeStateRef,
  getPermissionModeScopeKey,
} from "./permission-mode";
import type { ListenerRuntime } from "./types";

/**
 * The stable marker both tier write entry points answer with.
 *
 * `change_device_state` carries it as `loop_error.error_code`; `runtime_start`
 * carries it as `runtime_start_response.error_code`. The message text is for a
 * human and may change; this token is the contract.
 */
export const PERMISSION_MODE_LOCKED = "permission_mode_locked";

export type ScheduledRunPermission = {
  runId: string;
  agentId: string | null;
  conversationId: string;
  mode: PermissionMode;
};

/**
 * The state a running turn classifies with, and who installed it: the batch id
 * when it came from a scheduled batch, `null` when a test installed it. The
 * owner is what lets a dispatch release *its own* activation only.
 */
type ActiveTurn = {
  state: ConversationPermissionModeState;
  owner: string | null;
};

/** A batch binding: the detached state plus who it belongs to. */
type BatchBinding = {
  state: ConversationPermissionModeState;
  agentId: string | null;
  conversationId: string | null;
};

type Registry = {
  /** Every run that currently owns its conversation, keyed by run id. */
  runs: Map<string, ScheduledRunPermission>;
  /** Detached per-turn state, keyed by the batch that will start the turn. */
  batches: Map<string, BatchBinding>;
  /** The state of each conversation's running turn, keyed by scope. */
  activeTurns: Map<string, ActiveTurn>;
};

/**
 * Per-listener state, keyed weakly so a dropped listener's registry is
 * collectable without a reset. The reset replaces the map outright: a strong
 * side table (a `Set` of registries) would retain one entry per listener a test
 * creates for the life of the process.
 */
let registriesByListener = new WeakMap<ListenerRuntime, Registry>();

function registryFor(listener: ListenerRuntime): Registry {
  let registry = registriesByListener.get(listener);
  if (!registry) {
    registry = { runs: new Map(), batches: new Map(), activeTurns: new Map() };
    registriesByListener.set(listener, registry);
  }
  return registry;
}

function runScopeKey(run: ScheduledRunPermission): string {
  return getPermissionModeScopeKey(run.agentId, run.conversationId);
}

/**
 * Register the tier a run is about to execute with. Call before enqueueing, so
 * the lock covers the gap between the run owning the conversation and its turn
 * starting; clear it in `finally`.
 */
export function registerScheduledRunPermission(
  listener: ListenerRuntime,
  run: ScheduledRunPermission,
): void {
  registryFor(listener).runs.set(run.runId, run);
}

/** Drop the run's registration. Returns whether a registration was removed. */
export function clearScheduledRunPermission(
  listener: ListenerRuntime,
  runId: string,
): boolean {
  return registryFor(listener).runs.delete(runId);
}

/**
 * Register the run and publish the lock, as one all-or-nothing step.
 *
 * A half-installed lock is worse than either end state: if the status push
 * throws after the registration lands, the client is never told editing is
 * blocked, and the conversation stays refused until the process restarts. So a
 * failed push unregisters and rethrows — the run does not start at all.
 *
 * `release` is the matching teardown: it always clears the registration and
 * tries to publish the unlocked state; a failed unlock push must not leave the
 * registration behind or mask the run's own error, so it is swallowed after the
 * clear.
 */
export function installScheduledRunPermission(
  listener: ListenerRuntime,
  run: ScheduledRunPermission,
  pushStatus: () => void,
): () => void {
  registerScheduledRunPermission(listener, run);
  try {
    pushStatus();
  } catch (error) {
    clearScheduledRunPermission(listener, run.runId);
    throw error;
  }
  return () => {
    clearScheduledRunPermission(listener, run.runId);
    try {
      pushStatus();
    } catch {
      // The lock is gone; a client that missed the unlock re-reads the status
      // (it is also pushed by the replayed state on reconnect).
    }
  };
}

/**
 * True while a scheduled run owns this conversation's permission tier.
 *
 * The check is the write gate for `change_device_state` and `runtime_start`, and
 * the source of the `permission_mode_locked` status field. It uses the same
 * scope key as the preference map, so `agent:<id>::conversation:default` and
 * `conversation:<id>` agree with the state the run would otherwise mutate.
 */
export function isModeLocked(
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
): boolean {
  const scopeKey = getPermissionModeScopeKey(agentId, conversationId);
  for (const run of registryFor(listener).runs.values()) {
    if (runScopeKey(run) === scopeKey) return true;
  }
  return false;
}

/**
 * The `permission_mode_locked` field for a status projection.
 *
 * Only a **fully scoped** status (agent and conversation both named in the
 * request) reports the lock — explicit `false` when no run holds it — because a
 * client editing the tier needs the authoritative answer for that conversation.
 * An unscoped or agent-only status omits the field: a lock is a fact about one
 * conversation, and an absent field means "not asked about a conversation"
 * rather than a false negative. The write is refused server-side either way.
 */
export function buildPermissionModeLockedField(
  listener: ListenerRuntime,
  scope: { agent_id?: string | null; conversation_id?: string | null },
  agentId: string | null,
  conversationId: string,
): { permission_mode_locked?: boolean } {
  if (!scope.agent_id || !scope.conversation_id) return {};
  return {
    permission_mode_locked: isModeLocked(listener, agentId, conversationId),
  };
}

/** Narrower mode = stricter rank, so a merged turn is never wider than a task. */
const PERMISSION_MODE_RANK: Record<PermissionMode, number> = {
  strict: -1,
  standard: 0,
  acceptEdits: 1,
  unrestricted: 2,
};

/**
 * Bind the runs' tier to the batch that carries their queue items.
 *
 * Returns whether a binding was made. A batch with no scheduled item is left
 * alone, so a user batch keeps reading the conversation preference.
 *
 * Two coalescing rules, both fail-closed:
 *
 * - A batch can merge several `cron_prompt` items, so the binding is at least as
 *   strict as every run in it — the same narrowest-tier rule the TUI applies in
 *   `mergeTuiTurnPermissions` (which lives above this layer and cannot be
 *   imported here).
 * - An item whose owning run is already gone (consumed into the batch, then the
 *   run was cancelled or timed out) is *unknown*, not *unconstrained*: the
 *   floor is `FAIL_CLOSED_PERMISSION_TIER`, so a live `unrestricted` run cannot
 *   drag an orphan onto its tier. It must never fall back to the user's
 *   preference either.
 */
export function bindScheduledTurnPermission(
  listener: ListenerRuntime,
  batch: DequeuedBatch,
): boolean {
  const runs = findRegisteredRuns(listener, batch);
  const scheduled = batch.items.filter((item) => item.kind === "cron_prompt");
  if (scheduled.length === 0) return false;

  let mode: PermissionMode = runs[0]?.mode ?? FAIL_CLOSED_PERMISSION_TIER;
  for (const run of runs.slice(1)) {
    if (PERMISSION_MODE_RANK[run.mode] < PERMISSION_MODE_RANK[mode]) {
      mode = run.mode;
    }
  }
  if (scheduled.length > runs.length) {
    // At least one scheduled item lost its run: unknown, so floor the batch.
    if (
      PERMISSION_MODE_RANK[FAIL_CLOSED_PERMISSION_TIER] <
      PERMISSION_MODE_RANK[mode]
    ) {
      mode = FAIL_CLOSED_PERMISSION_TIER;
    }
  }
  const first = batch.items.find((item) => item.kind === "cron_prompt");
  bindDetachedState(
    listener,
    batch,
    { mode, unattended: true },
    {
      agentId: first?.agentId ?? null,
      conversationId: first?.conversationId ?? null,
    },
  );
  return true;
}

/**
 * A detached object, never the shared one: the turn may read and the checker
 * may consult it, but no write here can reach `permissionModeByConversation`.
 *
 * No size cap: a batch binding is consumed synchronously at turn start
 * (`takeScheduledTurnPermissionState`, before the first `await`) and released by
 * `withScheduledTurnPermission`'s `finally` when the turn ends, so the map holds
 * at most the batches that are actually dispatching. Evicting under pressure
 * would silently drop a scheduled turn back to the user's tier, which is the
 * fail-open this module exists to prevent.
 */
function bindDetachedState(
  listener: ListenerRuntime,
  batch: DequeuedBatch,
  state: ConversationPermissionModeState,
  scope: { agentId: string | null; conversationId: string | null },
): void {
  registryFor(listener).batches.set(batch.batchId, { state, ...scope });
}

function findRegisteredRuns(
  listener: ListenerRuntime,
  batch: DequeuedBatch,
): ScheduledRunPermission[] {
  const registry = registryFor(listener);
  const runs: ScheduledRunPermission[] = [];
  for (const item of batch.items) {
    if (item.kind !== "cron_prompt" || typeof item.runId !== "string") continue;
    const run = registry.runs.get(item.runId);
    if (run) runs.push(run);
  }
  return runs;
}

/**
 * Take the detached state for a starting turn, if this batch carries one.
 *
 * One-shot: the entry is removed so a later turn on the same batch id (or a
 * replay of a recovered turn) can never inherit the task tier. The state also
 * becomes the conversation's *active turn* state, so every in-turn consumer
 * reads the same object (see `getTurnPermissionState`).
 */
export function takeScheduledTurnPermissionState(
  listener: ListenerRuntime,
  batchId: string,
): ConversationPermissionModeState | undefined {
  const registry = registryFor(listener);
  const binding = registry.batches.get(batchId);
  if (!binding) return undefined;
  registry.batches.delete(batchId);
  registry.activeTurns.set(
    getPermissionModeScopeKey(binding.agentId, binding.conversationId),
    { state: binding.state, owner: batchId },
  );
  return binding.state;
}

/**
 * The state an in-turn consumer must classify with.
 *
 * During a scheduled turn this is the detached task tier, so approval recovery
 * inside that turn is classified at the task's tier with `unattended` set —
 * exactly what the turn's own send path uses. Outside a scheduled turn it is the
 * conversation preference *by identity*, so a live mode change still reaches the
 * checker.
 */
export function getTurnPermissionState(
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
): ConversationPermissionModeState {
  const active = registryFor(listener).activeTurns.get(
    getPermissionModeScopeKey(agentId, conversationId),
  );
  return (
    active?.state ??
    getOrCreateConversationPermissionModeStateRef(
      listener,
      agentId,
      conversationId,
    )
  );
}

/**
 * Clear the activation a dispatch installed for its batch, and only that one.
 *
 * The dispatch owns this call because the leak window is *before* the turn's own
 * `try`: a batch is taken (which activates its state) and then the lifecycle
 * begin can throw, so the turn's `finally` never runs. Releasing by owner here
 * cannot clobber a newer turn's state on the same conversation.
 */
export function releaseScheduledTurnPermission(
  listener: ListenerRuntime,
  batchId: string,
): void {
  const registry = registryFor(listener);
  for (const [scopeKey, active] of registry.activeTurns) {
    if (active.owner === batchId) registry.activeTurns.delete(scopeKey);
  }
}

/** Drop the conversation's active-turn state when its turn is over. */
export function releaseTurnPermissionState(
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
): void {
  registryFor(listener).activeTurns.delete(
    getPermissionModeScopeKey(agentId, conversationId),
  );
}

/** Test-only entry point for a turn whose state was not taken from a batch. */
export function activateTurnPermissionState(
  listener: ListenerRuntime,
  agentId: string | null,
  conversationId: string | null,
  state: ConversationPermissionModeState,
): void {
  registryFor(listener).activeTurns.set(
    getPermissionModeScopeKey(agentId, conversationId),
    { state, owner: null },
  );
}

/**
 * Bind the batch's tier for the dispatch it is about to make, and release the
 * binding when that dispatch returns.
 *
 * The release is what keeps a binding from outliving its turn: a dispatch that
 * throws before the turn takes the state leaves nothing behind, and a finished
 * turn cannot lend its tier to a later batch.
 */
export async function withScheduledTurnPermission<T>(
  listener: ListenerRuntime,
  batch: DequeuedBatch,
  run: () => Promise<T>,
): Promise<T> {
  bindScheduledTurnPermission(listener, batch);
  try {
    return await run();
  } finally {
    registryFor(listener).batches.delete(batch.batchId);
    // A dispatch that throws after the take (the lifecycle begin refuses, say)
    // never reaches the turn's own cleanup, so the activation is released here.
    releaseScheduledTurnPermission(listener, batch.batchId);
  }
}

/** Clear every registry. Tests only — production has one long-lived listener. */
export function __testResetScheduledTurnPermissions(): void {
  registriesByListener = new WeakMap<ListenerRuntime, Registry>();
}
