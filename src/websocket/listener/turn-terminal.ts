import type { Buffers } from "@/cli/helpers/accumulator";
import type { UsageStatistics } from "@/types/protocol";
import type { StopReasonType } from "@/types/protocol_v2";
import { debugWarn } from "@/utils/debug";
import { TO_SUBSCRIBERS } from "./connection";
import {
  emitInterruptedStatusDelta,
  emitProtocolV2Message,
  emitRuntimeStateUpdates,
} from "./protocol-outbound";
import { emitLoopErrorNotice } from "./recoverable-notices";
import type { ListenerTransport } from "./transport";
import type { TurnFinishTransition, TurnLease } from "./turn-lifecycle";
import type { ConversationRuntime } from "./types";

export function buildTurnUsage(usage: Buffers["usage"]): UsageStatistics {
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    step_count: usage.stepCount,
    cached_input_tokens: usage.cachedInputTokens,
    cache_write_tokens: usage.cacheWriteTokens,
    reasoning_tokens: usage.reasoningTokens,
    ...(usage.contextTokens !== undefined
      ? { context_tokens: usage.contextTokens }
      : {}),
  };
}

export function finishListenerTurn(
  runtime: ConversationRuntime,
  lease: TurnLease,
  options: {
    stopReason: StopReasonType;
    socket?: ListenerTransport;
    runId?: string | null;
    agentId?: string | null;
    conversationId: string;
    turnId?: string;
    error?: string;
    errorNotice?: Omit<
      Parameters<typeof emitLoopErrorNotice>[2],
      "stopReason" | "isTerminal"
    >;
    usage?: UsageStatistics;
    /**
     * The turn's single ledger row.
     *
     * Required on purpose: every terminal path — including the ones that end
     * inside approval recovery — must hand one down, so "the writer was forgotten"
     * is a compile error rather than a silently missing row. It is invoked here,
     * once, and only after the transition below reports `finished`.
     */
    ledgerUsage: () => void;
  },
): TurnFinishTransition {
  const transition = runtime.turnLifecycle.finish(lease, options.stopReason);
  if (!transition.finished) {
    return transition;
  }

  // One ledger row per finished turn. The transition above is the exact-once gate
  // the lifecycle already enforces, so a stale or duplicate finalizer never
  // reaches this line. A sink that throws must not fail the turn either: usage is
  // observability, and the row is written by `createListenerTurnLedgerSink`, which
  // already treats a dropped write as a debug line.
  try {
    options.ledgerUsage();
  } catch (error) {
    debugWarn(
      "usage",
      `listener turn usage write failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  // Publish the terminal failure before idle can complete the accepted send.
  // The lifecycle transition above prevents stale or duplicate finalizers
  // from emitting either the failure or its following status snapshots.
  if (options.socket && options.errorNotice) {
    const runId =
      options.errorNotice.runId ?? options.runId ?? transition.runId;
    const message = emitLoopErrorNotice(options.socket, runtime, {
      ...options.errorNotice,
      stopReason: options.stopReason,
      isTerminal: true,
      runId,
      agentId: options.agentId,
      conversationId: options.conversationId,
    });
    runtime.lastTerminalLoopErrorMessage =
      message ?? options.errorNotice.message;
    runtime.lastTerminalLoopErrorRunId = runId ?? null;
  }

  // Explicit abort projects the interrupted state when it moves the lease to
  // cancelling. Only server-originated cancellation reaches finish from active.
  if (
    options.stopReason === "cancelled" &&
    transition.previousKind === "active" &&
    options.socket
  ) {
    emitInterruptedStatusDelta(options.socket, runtime, {
      runId: options.runId ?? transition.runId,
      agentId: options.agentId,
      conversationId: options.conversationId,
    });
  }

  if (transition.previousKind === "active") {
    emitRuntimeStateUpdates(runtime, {
      agent_id: options.agentId ?? null,
      conversation_id: options.conversationId,
    });
  }
  if (options.socket && options.turnId) {
    emitProtocolV2Message(
      options.socket,
      runtime,
      {
        type: "turn_finished",
        turn_id: options.turnId,
        stop_reason: options.stopReason,
        ...((options.runId ?? transition.runId)
          ? { run_id: options.runId ?? transition.runId ?? undefined }
          : {}),
        ...(options.error ? { error: options.error } : {}),
        ...(options.usage ? { usage: options.usage } : {}),
      },
      {
        agent_id: options.agentId,
        conversation_id: options.conversationId,
      },
      TO_SUBSCRIBERS,
    );
  }
  return transition;
}
