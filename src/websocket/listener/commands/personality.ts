import type WebSocket from "ws";
import type { ApplyPersonalityToMemoryResult } from "@/agent/personality";
import { DEFAULT_CREATE_AGENT_PERSONALITIES } from "@/agent/personality-presets";
import { settingsManager } from "@/settings-manager";
import type {
  AgentPersonalityApplyCommand,
  AgentPersonalityApplyReason,
  AgentPersonalityApplyResponseMessage,
  AgentPersonalityPresetId,
} from "@/types/personality-protocol";
import { getErrorMessage } from "@/utils/error";
import { isAgentPersonalityApplyCommand } from "@/websocket/listener/personality-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * P-13 `agent_personality_apply` (W4): switch an agent's memory repo to one of
 * the five built-in presets.
 *
 * The operation is `applyPersonalityToMemory` from `@/agent/personality` — a
 * **memory-repo rewrite** that edits the persona/human files and commits them.
 * Two consequences shape this whole module:
 *
 * 1. It touches a git worktree, so two concurrent switches corrupt each other.
 *    {@link inFlight} serialises them in-process (D-4); the second request is
 *    answered `busy` immediately rather than queued, because a queued request is
 *    indistinguishable from an unanswered one for a desktop client.
 * 2. The local-memfs branch only *registers* the commit (the frozen prefix is
 *    applied at an application point, never from a handler), so a successful
 *    switch is normally `requires_recompile: true`.
 *
 * Every failure becomes a `reason` from the fixed vocabulary (D-5); the original
 * message only ever lands in `error`. Nothing may reject out of the detached
 * task: it has no awaiting caller, so a rejection would reach the client as a
 * timeout instead of an answer.
 */

/**
 * The in-process serialisation lock (D-4).
 *
 * `string` rather than `boolean` so an operator reading a log can tell which
 * agent held it. Set in {@link handlePersonalityCommand} — the **synchronous**
 * entry — not in the detached task: two frames arriving in the same tick both
 * pass a check made inside the async body, which is exactly the race the lock
 * exists to stop. Released in the task's `finally`.
 */
let inFlight: string | null = null;

export type PersonalityProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
  /**
   * Test seam, defaulting to `settingsManager.isMemfsEnabled`. Injected rather
   * than module-mocked: `mock.module` is process-global in Bun and would leak
   * into every other listener test sharing the worker (AGENTS.md §Test mock
   * isolation).
   */
  isMemfsEnabled?: (agentId: string) => boolean;
  /** Test seam, defaulting to `applyPersonalityToMemory` (a real repo rewrite). */
  applyPersonality?: (params: {
    agentId: string;
    personalityId: AgentPersonalityPresetId;
  }) => Promise<ApplyPersonalityToMemoryResult>;
};

type PersonalitySend = (payload: unknown) => boolean;

/** The five presets, as a set for `unknown_personality` checks. */
const PRESET_IDS: ReadonlySet<string> = new Set(
  DEFAULT_CREATE_AGENT_PERSONALITIES,
);

/**
 * Whether `value` is one of the five accepted presets.
 *
 * Deliberately narrower than `PersonalityId`: `coding`, `claude` and `codex` are
 * real presets for agent creation but are not in the `create_agent` set this
 * command mirrors, so they are `unknown_personality` here too.
 */
export function isAgentPersonalityPresetId(
  value: string,
): value is AgentPersonalityPresetId {
  return PRESET_IDS.has(value);
}

/**
 * Map a thrown apply failure onto the D-5 vocabulary.
 *
 * `applyPersonalityToMemory` refuses a dirty memory worktree by throwing an
 * `Error` whose message begins "Memory repo has uncommitted changes." — it has
 * no dedicated error class, and that module is outside this work package, so the
 * message is the only signal available. Matching on it here (rather than
 * forwarding the text as a `reason`) is what keeps `reason` on five values.
 * Everything else is `apply_failed`.
 */
export function classifyPersonalityApplyError(error: unknown): {
  reason: AgentPersonalityApplyReason;
  error: string;
} {
  const message = getErrorMessage(error);
  if (/memory repo has uncommitted changes/i.test(message)) {
    return { reason: "dirty_worktree", error: message };
  }
  return { reason: "apply_failed", error: message };
}

function createPersonalitySend(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): PersonalitySend {
  return (payload) =>
    safeSocketSend(
      socket,
      payload,
      "listener_personality_send_failed",
      "listener_personality_protocol",
    );
}

function failureResponse(
  requestId: string,
  reason: AgentPersonalityApplyReason,
  error: string,
): AgentPersonalityApplyResponseMessage {
  // `changed`/`applied`/`requires_recompile` stay in the shape on every
  // response: a client must not have to branch on `success` to read them.
  return {
    type: "agent_personality_apply_response",
    request_id: requestId,
    success: false,
    changed: false,
    applied: false,
    requires_recompile: false,
    reason,
    error,
  };
}

/**
 * Apply one preset to one agent, answering exactly once.
 *
 * Precondition order is preset, then memfs, then the rewrite: a typo must be
 * reported as `unknown_personality` even on an agent whose memfs is off, so the
 * client learns the value it sent is wrong rather than that the agent is
 * misconfigured.
 */
async function applyPersonalityForCommand(
  command: AgentPersonalityApplyCommand,
  deps: {
    isMemfsEnabled: (agentId: string) => boolean;
    applyPersonality: PersonalityProtocolCommandContext["applyPersonality"];
  },
  send: PersonalitySend,
): Promise<void> {
  const requestId = command.request_id;

  if (!isAgentPersonalityPresetId(command.personality)) {
    send(
      failureResponse(
        requestId,
        "unknown_personality",
        `Unknown personality "${command.personality}"; expected one of ${[
          ...DEFAULT_CREATE_AGENT_PERSONALITIES,
        ].join(", ")}.`,
      ),
    );
    return;
  }
  const personalityId = command.personality;

  let memfsEnabled: boolean;
  try {
    memfsEnabled = deps.isMemfsEnabled(command.agent_id);
  } catch (error) {
    // A settings read that throws (uninitialized manager, corrupt file) is not
    // "memfs disabled": reporting it as such would send the operator to
    // `/memory memfs enable` for a different problem.
    send(failureResponse(requestId, "apply_failed", getErrorMessage(error)));
    return;
  }
  if (!memfsEnabled) {
    send(
      failureResponse(
        requestId,
        "memfs_disabled",
        `Memory filesystem is disabled for agent ${command.agent_id}; enable it before switching personality.`,
      ),
    );
    return;
  }

  const applyPersonality =
    deps.applyPersonality ??
    (async (params: {
      agentId: string;
      personalityId: AgentPersonalityPresetId;
    }) => {
      // Dynamic import, matching `commands/skills-agents.ts`: `agent/personality`
      // pulls the git/exec machinery, which a listener that never switches a
      // personality should not pay for at module load.
      const { applyPersonalityToMemory } = await import("@/agent/personality");
      return applyPersonalityToMemory(params);
    });
  let result: ApplyPersonalityToMemoryResult;
  try {
    result = await applyPersonality({
      agentId: command.agent_id,
      personalityId,
    });
  } catch (error) {
    const failure = classifyPersonalityApplyError(error);
    send(failureResponse(requestId, failure.reason, failure.error));
    return;
  }

  send({
    type: "agent_personality_apply_response",
    request_id: requestId,
    success: true,
    changed: result.changed,
    // A no-op switch means the requested preset is already what the repo
    // says, so it is in effect; a real rewrite is registered but not applied
    // until a recompile, hence the mirror-image flags.
    applied: !result.changed,
    requires_recompile: result.changed,
  } satisfies AgentPersonalityApplyResponseMessage);
}

/**
 * `agent_personality_apply` dispatch entry (synchronous, like every other
 * listener family): claim the frame, schedule the work, return `true`.
 *
 * The busy check **and** the lock acquisition happen here, before
 * `runDetachedListenerTask` — see {@link inFlight}.
 */
export function handlePersonalityCommand(
  parsed: unknown,
  context: PersonalityProtocolCommandContext,
): boolean {
  if (!isAgentPersonalityApplyCommand(parsed)) return false;
  const command = parsed;
  const { socket, safeSocketSend, runDetachedListenerTask } = context;
  const send = createPersonalitySend(socket, safeSocketSend);

  if (inFlight !== null) {
    // Not queued on purpose (D-4): the desktop treats a missing answer as a
    // hung command, so the loser is told it lost instead of waiting its turn.
    send(
      failureResponse(
        command.request_id,
        "busy",
        `Another personality switch (${inFlight}) is still in progress.`,
      ),
    );
    return true;
  }

  inFlight = command.agent_id;
  const deps = {
    isMemfsEnabled:
      context.isMemfsEnabled ??
      ((agentId: string) => settingsManager.isMemfsEnabled(agentId)),
    applyPersonality: context.applyPersonality,
  };

  try {
    runDetachedListenerTask("agent_personality_apply", async () => {
      try {
        await applyPersonalityForCommand(command, deps, send);
      } finally {
        // Released even when `send` itself throws: a leaked lock would make
        // every later switch answer `busy` forever.
        inFlight = null;
      }
    });
  } catch (error) {
    // Scheduling failed, so no task holds the lock; release it here or it is
    // never released at all.
    inFlight = null;
    send(
      failureResponse(
        command.request_id,
        "apply_failed",
        getErrorMessage(error),
      ),
    );
  }
  return true;
}
