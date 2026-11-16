/**
 * Foreground Agent calls made from inside a subagent, plus the depth that
 * decides whether a turn takes that path at all.
 *
 * Kept apart from `task.ts`, which passes its launcher in: this module has no
 * import back into the Agent tool, so the launcher stays the caller's business.
 */

import {
  getCurrentWorkingDirectory,
  getRuntimeContext,
} from "@/runtime-context";
import { getRuntimeExecutionEnv } from "@/runtime-execution-settings";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { LIMITS, truncateByChars } from "@/tools/impl/truncation";
import { resolveSubagentDepth } from "@/tools/subagent-tool-policy";
import type { SubagentLaunchResult } from "@/types/subagent-protocol";

/**
 * Depth of the agent whose turn is executing, listener-hosted turns included.
 *
 * The env marker alone is not enough for a listener: it hosts the child's turn
 * in-process, so the depth arrives in the runtime execution settings instead.
 */
export function getCurrentSubagentDepth(): number {
  return resolveSubagentDepth(
    getRuntimeExecutionEnv(process.env, getRuntimeContext()?.executionSettings),
  );
}

/** One child's completion, as reported to a foreground waiter. */
export interface ForegroundOutcome {
  success: boolean;
  error?: string;
  agentId?: string;
  conversationId?: string;
  report?: string;
}

/**
 * How long a foreground Agent call may block before the child is stopped.
 *
 * A turn's `max_turns` counts steps, not wall clock, so nothing above this call
 * bounds it: without a ceiling here a child that never finishes takes the
 * parent's turn with it, and the parent has no way to interrupt it.
 */
export const FOREGROUND_TASK_TIMEOUT_MS = 10 * 60_000;

/** Launch one child, reporting its completion to `onComplete`. */
export type LaunchSubagent<A> = (
  args: A,
  options: { onComplete: (outcome: ForegroundOutcome) => void },
) => Promise<SubagentLaunchResult>;

/**
 * A subagent's Agent call blocks until the child finishes.
 *
 * A child that runs headless ends after its final report, so a background
 * completion notification would arrive after the turn that could have used it.
 * Several calls in one message still run together.
 *
 * `timeoutMs` replaces {@link FOREGROUND_TASK_TIMEOUT_MS}; `0` waits forever
 * rather than scheduling a timer that would fire on the next tick.
 */
export async function runForegroundTask<A extends { signal?: AbortSignal }>(
  args: A,
  launchSubagent: LaunchSubagent<A>,
  timeoutMs: number = FOREGROUND_TASK_TIMEOUT_MS,
): Promise<string> {
  let finish: (outcome: ForegroundOutcome) => void = () => {};
  const done = new Promise<ForegroundOutcome>((resolve) => {
    finish = resolve;
  });
  const result = await launchSubagent(args, { onComplete: finish });
  if (!result.success) return `Error: ${result.error}`;
  const { signal } = args;
  const abort = () =>
    backgroundTasks.get(result.task_id)?.abortController?.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const deadline = timeoutMs > 0 ? startDeadline(timeoutMs, abort) : undefined;
  try {
    if (signal?.aborted) abort();
    const outcome =
      deadline === undefined
        ? await done
        : await Promise.race([done, deadline.expired]);
    const agentId = outcome.agentId ?? result.agent_id;
    const conversationId = outcome.conversationId ?? result.conversation_id;
    const text = [
      `Agent ${outcome.success ? "completed" : "failed"} (task ${result.task_id})`,
      agentId ? `Agent ID: ${agentId}` : undefined,
      conversationId ? `Conversation ID: ${conversationId}` : undefined,
      `Output file: ${result.output_file}`,
      "",
      outcome.success
        ? outcome.report || ""
        : `Error: ${outcome.error || "Subagent execution failed"}`,
    ]
      .filter((line) => line !== undefined)
      .join("\n");
    return truncateByChars(text, LIMITS.TASK_OUTPUT_CHARS, "Task", {
      workingDirectory: getCurrentWorkingDirectory(),
    }).content;
  } finally {
    deadline?.cancel();
    signal?.removeEventListener("abort", abort);
  }
}

/** A scheduled stop, so the caller can cancel it in its own `finally`. */
interface Deadline {
  expired: Promise<ForegroundOutcome>;
  cancel: () => void;
}

/**
 * The losing half of the race: resolves once `timeoutMs` elapses, after asking
 * the child to stop. It resolves instead of rejecting so the caller renders the
 * same "Agent failed" body it renders for any other failure.
 */
function startDeadline(timeoutMs: number, abort: () => void): Deadline {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<ForegroundOutcome>((resolve) => {
    timer = setTimeout(() => {
      abort();
      resolve({
        success: false,
        error: `the subagent did not finish within ${Math.round(timeoutMs / 60_000)} minutes, so it was asked to stop. Its work so far is in the output file.`,
      });
    }, timeoutMs);
  });
  return {
    expired,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
