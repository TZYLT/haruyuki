// Restart-time approval recovery: when a sync arrives and this process has no
// live approval state, consult the backend for pending approvals recorded in
// the conversation and rebuild what can be safely re-presented.

import { APIError } from "@letta-ai/letta-client/core/error";
import type { ApprovalResult } from "@/agent/approval-execution";
import {
  getResumeDataFromBackend,
  type ResumeData,
} from "@/agent/check-approval";
import {
  buildPendingToolCallRecoveryDecisions,
  type PendingToolCallRecoveryDecision,
} from "@/agent/turn-recovery-policy";
import { getBackend } from "@/backend";
import {
  createPendingToolCallEvidenceLookup,
  forgetPendingToolCalls,
  readPendingToolCallEvidence,
} from "./pending-tool-calls";
import {
  clearRecoveredApprovalState,
  hasInterruptedCacheForScope,
} from "./runtime";
import type { ConversationRuntime } from "./types";

function isBackendNotFoundError(error: unknown): boolean {
  return (
    (error instanceof APIError &&
      (error.status === 404 || error.status === 422)) ||
    (error instanceof Error && error.name === "LocalBackendNotFoundError")
  );
}

/**
 * Turn the server's pending approvals into the §4.4 split using this
 * conversation's `pending-tool-calls.jsonl` evidence: started without a result
 * denies (`STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON`), completed replays its
 * recorded outcome as a precomputed result so nothing runs, and unstarted hands
 * the call to the normal approval path.
 *
 * Unreadable evidence, or any damaged row, classifies every call as started:
 * that is the conservative branch the contract pins (§4.4 last row, §4.5). The
 * file read itself already warns for `unreadable`; damaged rows are counted
 * silently there, so the warning is emitted here where the consequence is known.
 */
function buildRecoveryDecisions(
  conversationId: string,
  pendingApprovals: ResumeData["pendingApprovals"],
): PendingToolCallRecoveryDecision[] {
  const evidence = readPendingToolCallEvidence(conversationId);
  if (evidence.badLineCount > 0) {
    console.warn(
      `[pending-tool-calls] ${evidence.badLineCount} unreadable row(s) in the evidence ledger; treating every pending tool call for ${conversationId} as started (deny)`,
    );
  }
  return buildPendingToolCallRecoveryDecisions(
    pendingApprovals,
    createPendingToolCallEvidenceLookup(evidence),
  );
}

/**
 * The observer form of the same decisions. `pendingInterruptedResults` is the
 * approval payload this listener sends as its next input, so each decision gets
 * the wire shape that carries it: a denial, a replayed tool result for a
 * completed call (no execution), or a plain approval that the normal path owns.
 */
function toPendingInterruptedApprovalResults(
  decisions: PendingToolCallRecoveryDecision[],
): ApprovalResult[] {
  return decisions.map((decision): ApprovalResult => {
    if (decision.type === "deny") {
      return {
        type: "approval",
        tool_call_id: decision.approval.toolCallId,
        approve: false,
        reason: decision.reason,
      };
    }
    if (decision.precomputedResult) {
      return {
        type: "tool",
        tool_call_id: decision.approval.toolCallId,
        tool_return: decision.precomputedResult.toolReturn,
        status: decision.precomputedResult.status,
      };
    }
    return {
      type: "approval",
      tool_call_id: decision.approval.toolCallId,
      approve: true,
    };
  });
}

/**
 * `docs/51-6` §4.6: a crash-retained ledger is spent once this sync has rebuilt
 * it into decisions. Only the execution owner clears it — an observer sync has
 * not consumed the evidence, and another process may still be executing the
 * call it would delete.
 */
async function forgetRecoveredToolCallEvidence(
  conversationId: string,
): Promise<void> {
  try {
    await forgetPendingToolCalls(conversationId);
  } catch (error) {
    console.warn(
      `[pending-tool-calls] could not clear the recovered evidence for ${conversationId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function recoverApprovalStateForSync(
  runtime: ConversationRuntime,
  scope: { agent_id: string | null; conversation_id: string },
  deps: Partial<{
    getBackend: typeof getBackend;
    getResumeDataFromBackend: typeof getResumeDataFromBackend;
  }> = {},
  opts: {
    /**
     * The sync came from this conversation's execution owner (see
     * `SyncCommand.resume_interrupted_turn`): recovered calls may start a turn
     * now instead of waiting for this listener's next user message.
     */
    resumeInterruptedTurn?: boolean;
  } = {},
): Promise<void> {
  const resolvedDeps = {
    getBackend,
    getResumeDataFromBackend,
    ...deps,
  };
  if (!scope.agent_id) {
    clearRecoveredApprovalState(runtime);
    return;
  }
  if (hasInterruptedCacheForScope(runtime.listener, scope)) {
    clearRecoveredApprovalState(runtime);
    return;
  }

  const sameActiveScope =
    runtime.agentId === scope.agent_id &&
    runtime.conversationId === scope.conversation_id;

  if (sameActiveScope && runtime.turnLifecycle.kind !== "idle") {
    clearRecoveredApprovalState(runtime);
    return;
  }

  if (runtime.pendingApprovalResolvers.size > 0 && sameActiveScope) {
    clearRecoveredApprovalState(runtime);
    return;
  }

  const backend = resolvedDeps.getBackend();
  let agent: Awaited<ReturnType<typeof backend.retrieveAgent>>;
  try {
    agent = await backend.retrieveAgent(scope.agent_id);
  } catch (error) {
    if (isBackendNotFoundError(error)) {
      clearRecoveredApprovalState(runtime);
      return;
    }
    throw error;
  }

  let resumeData: ResumeData;
  try {
    resumeData = await resolvedDeps.getResumeDataFromBackend(
      agent,
      scope.conversation_id,
      {
        includeMessageHistory: false,
      },
    );
  } catch (error) {
    if (isBackendNotFoundError(error)) {
      clearRecoveredApprovalState(runtime);
      return;
    }
    throw error;
  }

  const pendingApprovals = resumeData.pendingApprovals ?? [];
  if (pendingApprovals.length === 0) {
    clearRecoveredApprovalState(runtime);
    return;
  }

  // Re-check liveness after the backend awaits: a turn or live approval that
  // started meanwhile owns this conversation's approval state.
  if (
    hasInterruptedCacheForScope(runtime.listener, scope) ||
    (sameActiveScope &&
      (runtime.turnLifecycle.kind !== "idle" ||
        runtime.pendingApprovalResolvers.size > 0))
  ) {
    return;
  }

  // Interrupted calls follow the three-way evidence split. An execution-owner
  // sync resumes them now; observer sync parks them for the next input without
  // closing calls that another process may still be executing.
  const decisions = buildRecoveryDecisions(
    scope.conversation_id,
    pendingApprovals,
  );

  if (!opts.resumeInterruptedTurn) {
    runtime.pendingInterruptedResults =
      toPendingInterruptedApprovalResults(decisions);
    runtime.pendingInterruptedContext = {
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      continuationEpoch: runtime.continuationEpoch,
    };
    runtime.pendingInterruptedToolCallIds = null;
    clearRecoveredApprovalState(runtime);
    return;
  }

  runtime.pendingInterruptedResults = null;
  runtime.pendingInterruptedContext = null;
  runtime.pendingInterruptedToolCallIds = null;
  runtime.recoveredApprovalState = {
    agentId: scope.agent_id,
    conversationId: scope.conversation_id,
    autoDecisions: decisions,
    allApprovals: pendingApprovals,
  };
  await forgetRecoveredToolCallEvidence(scope.conversation_id);
  return undefined;
}
