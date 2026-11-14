import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import {
  type ApprovalResult,
  executeApprovalBatch,
} from "@/agent/approval-execution";
import type { PendingToolCallOutcome } from "@/agent/turn-recovery-policy";
import { computeDiffPreviews } from "@/helpers/diff-preview";
import { formatPermissionDenial } from "@/permissions/format-denial";
import type { PermissionModeState } from "@/tools/permission-mode-state";
import type { ApprovalClassificationEndMessage } from "@/types/approval-classification-protocol";
import type {
  ApprovalResponseBody,
  ApprovalResponseDecision,
  ControlRequest,
} from "@/types/protocol_v2";
import { mergeImageFailureModesByMessageOtid } from "@/utils/message-image-normalization";
import {
  clearPendingApprovalBatchIds,
  collectApprovalResultToolCallIds,
  collectDecisionToolCallIds,
  rememberPendingApprovalBatchIds,
  requestApprovalOverWS,
  validateApprovalResultIds,
} from "./approval";
import {
  applySuggestedPermissionsForApproval,
  buildApprovalSuggestionPayload,
  classifyApprovalsWithSuggestions,
} from "./approval-suggestions";
import { TO_SUBSCRIBERS } from "./connection";
import { appendQueuedTurnToInput } from "./continuation-input";
import {
  createToolExecutionOutputEmitter,
  emitInterruptToolReturnMessage,
  emitToolExecutionAbortedEvents,
  emitToolExecutionFinishedEvents,
  emitToolExecutionStartedEvents,
  normalizeExecutionResultsForInterruptParity,
} from "./interrupts";
import {
  appendPendingToolCallResult,
  appendPendingToolCallStart,
  type PendingToolCallResult,
} from "./pending-tool-calls";
import {
  createLifecycleMessageBase,
  emitCanonicalMessageDelta,
  emitDequeuedUserMessage,
  emitProtocolV2Message,
  emitRuntimeStateUpdates,
} from "./protocol-outbound";
import { consumeQueuedTurn } from "./queue";
import { debugLogApprovalResumeState } from "./recovery";
import { ensureSecretsHydratedForAgent } from "./secrets-sync";
import {
  type ApprovalContinuationSendResult,
  markAwaitingAcceptedApprovalContinuationRunId,
  sendApprovalContinuationWithRetry,
} from "./send";
import { injectQueuedSkillContent } from "./skill-injection";
import { isListenerTransportOpen, type ListenerTransport } from "./transport";
import type { TurnCorrelation } from "./turn-correlation";
import {
  createTurnInputState,
  type TurnInputState,
  updateTurnInputMessagesPreservingOtids,
} from "./turn-input-state";
import type { TurnLease } from "./turn-lifecycle";
import { setTurnLoopStatus } from "./turn-status";
import type { ListenerTurnUsageRecorder } from "./turn-usage-record";
import type { ConversationRuntime } from "./types";

type ApprovalTransportOpenResult = "open" | "interrupted";

type WaitForApprovalTransportOpen = (
  socket: ListenerTransport,
  shouldInterrupt: () => boolean,
) => Promise<ApprovalTransportOpenResult>;

type Decision =
  | {
      type: "approve";
      approval: {
        toolCallId: string;
        toolName: string;
        toolArgs: string;
      };
      reason?: string;
    }
  | {
      type: "deny";
      approval: {
        toolCallId: string;
        toolName: string;
        toolArgs: string;
      };
      reason: string;
    };

type ApprovalBranchProgress = {
  turnInput: TurnInputState;
  dequeuedBatchId: string;
  pendingNormalizationInterruptedToolCallIds: string[];
  turnToolContextId: string | null;
  lastExecutionResults: ApprovalResult[] | null;
  lastExecutingToolCallIds: string[];
  lastNeedsUserInputToolCallIds: string[];
  lastApprovalContinuationAccepted: boolean;
};

export type ApprovalBranchResult =
  | ({
      kind: "continue";
      stream: Stream<LettaStreamingResponse>;
    } & ApprovalBranchProgress)
  | ({ kind: "interrupted" } & ApprovalBranchProgress)
  | ({
      kind: "terminal";
      drainResult: Extract<
        ApprovalContinuationSendResult,
        { kind: "terminal" }
      >["drainResult"];
    } & ApprovalBranchProgress)
  | { kind: "error"; message: string };

const APPROVAL_TRANSPORT_REOPEN_POLL_MS = 50;

async function waitForApprovalTransportOpen(
  socket: ListenerTransport,
  shouldInterrupt: () => boolean,
): Promise<ApprovalTransportOpenResult> {
  if (isListenerTransportOpen(socket)) {
    return "open";
  }

  while (!shouldInterrupt()) {
    await new Promise((resolve) =>
      setTimeout(resolve, APPROVAL_TRANSPORT_REOPEN_POLL_MS),
    );

    if (isListenerTransportOpen(socket)) {
      return "open";
    }
  }

  return "interrupted";
}

export async function handleApprovalStop(params: {
  approvals: Array<{
    toolCallId: string;
    toolName: string;
    toolArgs: string;
  }>;
  runtime: ConversationRuntime;
  socket: ListenerTransport;
  agentId?: string;
  conversationId: string;
  turnWorkingDirectory: string;
  turnPermissionModeState: PermissionModeState;
  dequeuedBatchId: string;
  runId?: string;
  msgRunIds: string[];
  turnInput: TurnInputState;
  pendingNormalizationInterruptedToolCallIds: string[];
  turnToolContextId: string | null;
  turnLease: TurnLease;
  turnCorrelation?: TurnCorrelation;
  /** This turn's output is owned by an in-process caller, not a relay client. */
  processOwnedTurn?: boolean;
  buildSendOptions: () => Parameters<
    typeof sendApprovalContinuationWithRetry
  >[2];
  /**
   * The turn owner's usage accumulator.
   *
   * A pre-stream approval conflict resolves by draining a recovery stream; that
   * spend belongs to this same turn, so it is forwarded rather than dropped.
   */
  recordRecoveryUsage?: ListenerTurnUsageRecorder;
  dependencies?: {
    classifyApprovals?: typeof classifyApprovalsWithSuggestions;
    executeApprovalBatch?: typeof executeApprovalBatch;
    ensureSecretsHydrated?: typeof ensureSecretsHydratedForAgent;
    sendApprovalContinuation?: typeof sendApprovalContinuationWithRetry;
    waitForApprovalTransportOpen?: WaitForApprovalTransportOpen;
    appendPendingToolCallStart?: typeof appendPendingToolCallStart;
    appendPendingToolCallResult?: typeof appendPendingToolCallResult;
  };
}): Promise<ApprovalBranchResult> {
  const {
    approvals,
    runtime,
    socket,
    agentId,
    conversationId,
    turnWorkingDirectory,
    turnPermissionModeState,
    dequeuedBatchId,
    runId,
    msgRunIds,
    turnInput,
    turnToolContextId,
    turnLease,
    turnCorrelation,
    processOwnedTurn = false,
    buildSendOptions,
    dependencies,
  } = params;
  const abortSignal = turnLease.signal;
  const classifyApprovals =
    dependencies?.classifyApprovals ?? classifyApprovalsWithSuggestions;
  const executeApprovals =
    dependencies?.executeApprovalBatch ?? executeApprovalBatch;
  const ensureSecretsHydrated =
    dependencies?.ensureSecretsHydrated ?? ensureSecretsHydratedForAgent;
  const sendApprovalContinuation =
    dependencies?.sendApprovalContinuation ?? sendApprovalContinuationWithRetry;
  const waitForTransportOpen =
    dependencies?.waitForApprovalTransportOpen ?? waitForApprovalTransportOpen;
  const recordToolCallStart =
    dependencies?.appendPendingToolCallStart ?? appendPendingToolCallStart;
  const recordToolCallResult =
    dependencies?.appendPendingToolCallResult ?? appendPendingToolCallResult;

  if (approvals.length === 0) {
    return {
      kind: "error",
      message: "requires_approval stop returned no approvals",
    };
  }

  clearPendingApprovalBatchIds(runtime, approvals);
  rememberPendingApprovalBatchIds(runtime, approvals, dequeuedBatchId);
  const classificationRunId =
    runId || runtime.activeRunId || msgRunIds[msgRunIds.length - 1];
  const classificationScope = {
    agent_id: agentId,
    conversation_id: conversationId,
  };
  const { autoAllowed, autoDenied, needsUserInput } = await classifyApprovals(
    approvals,
    {
      treatAskAsDeny: false,
      requireArgsForAutoApprove: true,
      missingNameReason: "Tool call incomplete - missing name",
      workingDirectory: turnWorkingDirectory,
      permissionModeState: turnPermissionModeState,
      agentId,
      toolContextId: turnToolContextId ?? undefined,
    },
  );
  const classificationEnd: ApprovalClassificationEndMessage = {
    ...createLifecycleMessageBase(
      "approval_classification_end",
      classificationRunId,
    ),
    auto_allowed_tool_call_ids: autoAllowed.map(
      (entry) => entry.approval.toolCallId,
    ),
    auto_denied_tool_call_ids: autoDenied.map(
      (entry) => entry.approval.toolCallId,
    ),
    user_input_tool_call_ids: needsUserInput.map(
      (entry) => entry.approval.toolCallId,
    ),
  };
  emitCanonicalMessageDelta(
    socket,
    runtime,
    classificationEnd,
    classificationScope,
  );
  const continuationWasFullyAutoHandled = needsUserInput.length === 0;

  let pendingNeedsUserInput = [...needsUserInput];
  let lastNeedsUserInputToolCallIds = pendingNeedsUserInput.map(
    (ac) => ac.approval.toolCallId,
  );
  let lastExecutionResults: ApprovalResult[] | null = null;
  let lastExecutingToolCallIds: string[] = [];

  const shouldInterrupt = () =>
    abortSignal.aborted || !runtime.turnLifecycle.isCurrent(turnLease);

  const interruptTermination = (
    interruptedTurnInput: TurnInputState = turnInput,
    interruptedBatchId: string = dequeuedBatchId,
  ): ApprovalBranchResult => {
    return {
      kind: "interrupted",
      turnInput: interruptedTurnInput,
      dequeuedBatchId: interruptedBatchId,
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId,
      lastExecutionResults,
      lastExecutingToolCallIds,
      lastNeedsUserInputToolCallIds,
      lastApprovalContinuationAccepted: false,
    };
  };

  const decisions: Decision[] = [
    ...autoAllowed.map((ac) => ({
      type: "approve" as const,
      approval: ac.approval,
    })),
    ...autoDenied.map((ac) => ({
      type: "deny" as const,
      approval: ac.approval,
      reason: formatPermissionDenial(ac.permission, ac.denyReason),
    })),
  ];

  if (shouldInterrupt()) {
    return interruptTermination();
  }

  if (pendingNeedsUserInput.length > 0) {
    if (shouldInterrupt()) {
      return interruptTermination();
    }

    while (pendingNeedsUserInput.length > 0) {
      const ac = pendingNeedsUserInput.shift();
      if (!ac) {
        break;
      }

      if (shouldInterrupt()) {
        return interruptTermination();
      }

      const requestId = `perm-${ac.approval.toolCallId}`;
      const diffs = await computeDiffPreviews(
        ac.approval.toolName,
        ac.parsedArgs,
        turnWorkingDirectory,
      );
      if (shouldInterrupt()) {
        return interruptTermination();
      }
      const controlRequest: ControlRequest = {
        type: "control_request",
        request_id: requestId,
        request: {
          subtype: "can_use_tool",
          tool_name: ac.approval.toolName,
          input: ac.parsedArgs,
          tool_call_id: ac.approval.toolCallId,
          ...buildApprovalSuggestionPayload(ac.context),
          blocked_path: null,
          ...(diffs.length > 0 ? { diffs } : {}),
        },
        agent_id: agentId,
        conversation_id: conversationId,
      };

      let responseBody: ApprovalResponseBody;
      try {
        responseBody = await requestApprovalOverWS(
          runtime,
          socket,
          turnLease,
          requestId,
          controlRequest,
        );
      } catch (error) {
        if (shouldInterrupt()) {
          return interruptTermination();
        }
        throw error;
      }

      if (shouldInterrupt()) {
        return interruptTermination();
      }

      if ("decision" in responseBody) {
        const response = responseBody.decision as ApprovalResponseDecision;
        if (response.behavior === "allow") {
          const savedSuggestions = await applySuggestedPermissionsForApproval({
            decision: response,
            context: ac.context,
            workingDirectory: turnWorkingDirectory,
          });
          const finalApproval = response.updated_input
            ? {
                ...ac.approval,
                toolArgs: JSON.stringify(response.updated_input),
              }
            : ac.approval;
          decisions.push({
            type: "approve",
            approval: finalApproval,
            reason: response.message,
          });

          if (savedSuggestions && pendingNeedsUserInput.length > 0) {
            const reclassified = await classifyApprovalsWithSuggestions(
              pendingNeedsUserInput.map((entry) => entry.approval),
              {
                treatAskAsDeny: false,
                requireArgsForAutoApprove: true,
                missingNameReason: "Tool call incomplete - missing name",
                workingDirectory: turnWorkingDirectory,
                permissionModeState: turnPermissionModeState,
                agentId,
                toolContextId: turnToolContextId ?? undefined,
              },
            );

            decisions.push(
              ...reclassified.autoAllowed.map((entry) => ({
                type: "approve" as const,
                approval: entry.approval,
              })),
              ...reclassified.autoDenied.map((entry) => ({
                type: "deny" as const,
                approval: entry.approval,
                reason: formatPermissionDenial(
                  entry.permission,
                  entry.denyReason,
                ),
              })),
            );
            pendingNeedsUserInput = [...reclassified.needsUserInput];
            lastNeedsUserInputToolCallIds = pendingNeedsUserInput.map(
              (entry) => entry.approval.toolCallId,
            );
          }
        } else {
          decisions.push({
            type: "deny",
            approval: ac.approval,
            reason: response?.message || "Denied via WebSocket",
          });
        }
      } else {
        decisions.push({
          type: "deny",
          approval: ac.approval,
          reason: responseBody.error,
        });
      }
    }
  }

  if (shouldInterrupt()) {
    return interruptTermination();
  }

  const approvedDecisions = decisions.filter(
    (decision): decision is Extract<Decision, { type: "approve" }> =>
      decision.type === "approve",
  );
  const executionRunId =
    runId || runtime.activeRunId || msgRunIds[msgRunIds.length - 1];

  // A process-owned turn's results are consumed in-process, so there is no
  // client whose reconnect is worth waiting for. Relay-originated turns still
  // wait through transient disconnects so their output is not lost (#3522).
  if (
    approvedDecisions.length > 0 &&
    !processOwnedTurn &&
    !isListenerTransportOpen(socket)
  ) {
    const transportOpenResult = await waitForTransportOpen(
      socket,
      shouldInterrupt,
    );
    if (transportOpenResult === "interrupted") {
      return interruptTermination();
    }
  }

  if (shouldInterrupt()) {
    return interruptTermination();
  }
  lastExecutingToolCallIds = approvedDecisions.map(
    (decision) => decision.approval.toolCallId,
  );
  runtime.turnLifecycle.setExecutingToolCallIds(
    turnLease,
    lastExecutingToolCallIds,
  );
  setTurnLoopStatus(runtime, turnLease, "EXECUTING_CLIENT_SIDE_TOOL", {
    agent_id: agentId,
    conversation_id: conversationId,
  });
  emitRuntimeStateUpdates(runtime, {
    agent_id: agentId,
    conversation_id: conversationId,
  });
  emitToolExecutionStartedEvents(socket, runtime, {
    toolCalls: approvedDecisions.map((decision) => ({
      toolCallId: decision.approval.toolCallId,
      toolName: decision.approval.toolName,
      toolArgs: decision.approval.toolArgs,
    })),
    runId: executionRunId,
    agentId,
    conversationId,
  });
  const emitToolExecutionOutput = createToolExecutionOutputEmitter(
    socket,
    runtime,
    {
      runId: executionRunId,
      agentId,
      conversationId,
      shouldEmit: () => runtime.turnLifecycle.isCurrent(turnLease),
    },
  );

  if (shouldInterrupt()) {
    return interruptTermination();
  }

  // Broadcast new file content to web clients when a file-mutating tool
  // (Edit, Write) writes to disk, so all windows update immediately.
  const onFileWrite = (filePath: string, content: string) => {
    if (!runtime.turnLifecycle.isCurrent(turnLease)) return;
    emitProtocolV2Message(
      socket,
      runtime,
      {
        type: "file_ops",
        path: filePath,
        cg_entries: [],
        ops: [],
        source: "agent",
        document_content: content,
      } as never,
      {
        agent_id: agentId,
        conversation_id: conversationId,
      },
      TO_SUBSCRIBERS,
    );
  };

  let executionResults: Awaited<ReturnType<typeof executeApprovalBatch>>;
  let startRowsRecorded = false;
  try {
    if (agentId) {
      await ensureSecretsHydrated(runtime.listener, agentId);
    }
    if (shouldInterrupt()) {
      return interruptTermination();
    }
    // Intent before side effect: every approved call gets a durable `start` row
    // first (`docs/51-6` §4.3). If that record cannot be made, the batch must
    // not run at all — a missing start row would turn a crash window into
    // "looks like it never began", which is the double-execution path.
    const startWriteError = await recordApprovedToolCallStarts({
      decisions: approvedDecisions,
      conversationId,
      agentId,
      runId: executionRunId,
      appendStart: recordToolCallStart,
    });
    if (startWriteError) {
      executionResults = buildUnstartedToolCallResults(
        decisions,
        startWriteError,
      );
    } else {
      startRowsRecorded = true;
      executionResults = await executeApprovals(decisions, undefined, {
        toolContextId: turnToolContextId ?? undefined,
        abortSignal,
        onStreamingOutput: emitToolExecutionOutput,
        workingDirectory: turnWorkingDirectory,
        parentScope:
          agentId && conversationId ? { agentId, conversationId } : undefined,
        onFileWrite,
      });
      await recordToolCallResults({
        decisions,
        results: executionResults,
        runId: executionRunId,
        abortSignal,
        appendResult: recordToolCallResult,
      });
    }
  } catch (error) {
    // Execution threw before results exist, so the normal finished-events
    // emission below never runs. Close the client_tool_start lifecycle
    // events explicitly or observer UIs shimmer these tool calls forever.
    // Flush buffered tool output first so no progress frame lands after
    // the terminal end events. Skip emission when this owner lost the
    // turn lease (a replacement runtime owns terminal state now) or when
    // an interrupt is in flight (the interrupt path emits finished events
    // from the interrupted-results cache).
    emitToolExecutionOutput.flush();
    if (startRowsRecorded) {
      // The side effects may have happened. A result row that is missing or
      // wrong only lowers the next recovery's precision; it stays conservative.
      await recordInterruptedToolCallResults({
        decisions,
        runId: executionRunId,
        abortSignal,
        appendResult: recordToolCallResult,
      });
    }
    if (!shouldInterrupt()) {
      emitToolExecutionAbortedEvents(socket, runtime, {
        toolCallIds: lastExecutingToolCallIds,
        runId: executionRunId,
        agentId,
        conversationId,
      });
    }
    throw error;
  } finally {
    emitToolExecutionOutput.flush();
  }
  if (!runtime.turnLifecycle.isCurrent(turnLease)) {
    return interruptTermination();
  }
  const persistedExecutionResults = normalizeExecutionResultsForInterruptParity(
    runtime,
    executionResults,
    lastExecutingToolCallIds,
  );
  validateApprovalResultIds(
    decisions.map((decision) => ({
      approval: {
        toolCallId: decision.approval.toolCallId,
      },
    })),
    persistedExecutionResults,
  );
  emitToolExecutionFinishedEvents(socket, runtime, {
    approvals: persistedExecutionResults,
    runId: executionRunId,
    agentId,
    conversationId,
  });
  lastExecutionResults = persistedExecutionResults;
  emitInterruptToolReturnMessage(
    socket,
    runtime,
    persistedExecutionResults,
    executionRunId,
    "tool-return",
  );

  if (shouldInterrupt()) {
    return interruptTermination();
  }

  let nextTurnInput = createTurnInputState([
    {
      type: "approval",
      approvals: persistedExecutionResults,
      otid: crypto.randomUUID(),
    },
  ]);
  let continuationBatchId = dequeuedBatchId;
  const sendOptions = buildSendOptions() ?? {};
  const consumedQueuedTurn = consumeQueuedTurn(runtime);
  if (consumedQueuedTurn) {
    const { dequeuedBatch, queuedTurn } = consumedQueuedTurn;
    turnCorrelation?.appendDequeuedBatch(dequeuedBatch.batchId);
    continuationBatchId = dequeuedBatch.batchId;
    nextTurnInput = appendQueuedTurnToInput(nextTurnInput, queuedTurn);
    emitDequeuedUserMessage(socket, runtime, queuedTurn, dequeuedBatch);
  }

  const nextInputWithSkillContent = injectQueuedSkillContent(
    nextTurnInput.messages,
    { socket, runtime, agentId, conversationId },
  );
  nextTurnInput = updateTurnInputMessagesPreservingOtids(
    nextTurnInput,
    nextInputWithSkillContent,
  );

  if (shouldInterrupt()) {
    return interruptTermination(nextTurnInput, continuationBatchId);
  }

  setTurnLoopStatus(runtime, turnLease, "SENDING_API_REQUEST", {
    agent_id: agentId,
    conversation_id: conversationId,
  });
  let sendResult: ApprovalContinuationSendResult;
  try {
    const imageFailureModesByMessageOtid = mergeImageFailureModesByMessageOtid(
      sendOptions.imageFailureModesByMessageOtid,
      nextTurnInput.imageFailureModesByMessageOtid,
    );
    sendResult = await sendApprovalContinuation(
      conversationId,
      nextInputWithSkillContent,
      {
        ...sendOptions,
        ...(imageFailureModesByMessageOtid
          ? { imageFailureModesByMessageOtid }
          : {}),
        ...(continuationWasFullyAutoHandled
          ? { allowResponseStateReuse: true }
          : {}),
      },
      socket,
      runtime,
      turnLease,
      params.recordRecoveryUsage
        ? { recordUsage: params.recordRecoveryUsage }
        : undefined,
    );
  } catch (error) {
    if (shouldInterrupt()) {
      return interruptTermination(nextTurnInput, continuationBatchId);
    }
    throw error;
  }
  if (sendResult.kind === "terminal") {
    return {
      kind: "terminal",
      drainResult: sendResult.drainResult,
      turnInput: nextTurnInput,
      dequeuedBatchId: continuationBatchId,
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId,
      lastExecutionResults,
      lastExecutingToolCallIds,
      lastNeedsUserInputToolCallIds,
      lastApprovalContinuationAccepted: false,
    };
  }
  const stream = sendResult.stream;

  clearPendingApprovalBatchIds(
    runtime,
    decisions.map((decision) => decision.approval),
  );
  if (agentId) {
    await debugLogApprovalResumeState(runtime, {
      agentId,
      conversationId,
      expectedToolCallIds: collectDecisionToolCallIds(
        decisions.map((decision) => ({
          approval: {
            toolCallId: decision.approval.toolCallId,
          },
        })),
      ),
      sentToolCallIds: collectApprovalResultToolCallIds(
        persistedExecutionResults,
      ),
    });
  }
  markAwaitingAcceptedApprovalContinuationRunId(
    runtime,
    turnLease,
    nextTurnInput.messages,
  );
  setTurnLoopStatus(runtime, turnLease, "PROCESSING_API_RESPONSE", {
    agent_id: agentId,
    conversation_id: conversationId,
  });

  runtime.turnLifecycle.setExecutingToolCallIds(turnLease, []);
  emitRuntimeStateUpdates(runtime, {
    agent_id: agentId,
    conversation_id: conversationId,
  });

  return {
    kind: "continue",
    stream,
    turnInput: nextTurnInput,
    dequeuedBatchId: continuationBatchId,
    pendingNormalizationInterruptedToolCallIds: [],
    turnToolContextId: null,
    lastExecutionResults,
    lastExecutingToolCallIds,
    lastNeedsUserInputToolCallIds,
    lastApprovalContinuationAccepted: true,
  };
}
// ── Pending tool-call evidence (`docs/51-6` §4) ─────────────────────

/**
 * Record one `start` row per approved call, in batch order, before
 * `executeApprovals` runs. Returns the first failure instead of throwing so the
 * caller can turn it into a tool error rather than a half-executed batch: after
 * a failure nothing in this batch runs.
 */
async function recordApprovedToolCallStarts(params: {
  decisions: Array<Extract<Decision, { type: "approve" }>>;
  conversationId: string;
  agentId: string | undefined;
  runId: string | undefined;
  appendStart: typeof appendPendingToolCallStart;
}): Promise<Error | null> {
  for (const decision of params.decisions) {
    try {
      await params.appendStart({
        runId: params.runId ?? "",
        toolCallId: decision.approval.toolCallId,
        toolName: decision.approval.toolName,
        conversationId: params.conversationId,
        agentId: params.agentId ?? "",
      });
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }
  return null;
}

/**
 * A batch whose start row could not be written never executes. Its approved
 * calls surface as tool errors so the model learns the calls did not run,
 * instead of the turn failing with no explanation.
 */
function buildUnstartedToolCallResults(
  decisions: Decision[],
  error: Error,
): ApprovalResult[] {
  return decisions.map((decision) =>
    decision.type === "deny"
      ? {
          type: "approval" as const,
          tool_call_id: decision.approval.toolCallId,
          approve: false as const,
          reason: decision.reason,
        }
      : {
          type: "tool" as const,
          tool_call_id: decision.approval.toolCallId,
          tool_return: `Error: tool call was not executed because the harness could not record its start (${error.message}).`,
          status: "error" as const,
        },
  );
}

/** Map each executed call's outcome onto the ledger's `result` row (§4.2). */
async function recordToolCallResults(params: {
  decisions: Decision[];
  results: ApprovalResult[];
  runId: string | undefined;
  abortSignal: AbortSignal;
  appendResult: typeof appendPendingToolCallResult;
}): Promise<void> {
  const resultByToolCallId = new Map(
    params.results.map((result) => [result.tool_call_id, result] as const),
  );
  for (const decision of params.decisions) {
    const outcome: PendingToolCallOutcome =
      decision.type === "deny"
        ? "denied"
        : outcomeFromExecutionResult(
            resultByToolCallId.get(decision.approval.toolCallId),
            params.abortSignal.aborted,
          );
    await appendToolCallResultSafely(params.appendResult, {
      runId: params.runId ?? "",
      toolCallId: decision.approval.toolCallId,
      outcome,
    });
  }
}

/** Outcomes for a batch that threw or was interrupted mid-flight. */
async function recordInterruptedToolCallResults(params: {
  decisions: Decision[];
  runId: string | undefined;
  abortSignal: AbortSignal;
  appendResult: typeof appendPendingToolCallResult;
}): Promise<void> {
  const approvedOutcome: PendingToolCallOutcome = params.abortSignal.aborted
    ? "cancelled"
    : "error";
  for (const decision of params.decisions) {
    await appendToolCallResultSafely(params.appendResult, {
      runId: params.runId ?? "",
      toolCallId: decision.approval.toolCallId,
      outcome: decision.type === "deny" ? "denied" : approvedOutcome,
    });
  }
}

function outcomeFromExecutionResult(
  result: ApprovalResult | undefined,
  aborted: boolean,
): PendingToolCallOutcome {
  if (result?.type === "tool" && result.status === "success") return "ok";
  if (aborted) return "cancelled";
  return "error";
}

/**
 * §4.3: a failed result write must not roll back the side effect and must not be
 * hidden — it only reduces the next recovery's precision, which stays deny.
 */
async function appendToolCallResultSafely(
  appendResult: typeof appendPendingToolCallResult,
  entry: PendingToolCallResult,
): Promise<void> {
  try {
    await appendResult(entry);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[pending-tool-calls] could not record result for ${entry.toolCallId}: ${detail}`,
    );
  }
}
