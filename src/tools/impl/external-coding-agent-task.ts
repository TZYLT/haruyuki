/**
 * Follow-up and resume plumbing for external coding workers.
 *
 * Claude Code and Codex resume by building a one-shot CLI command; OpenCode
 * resumes through the managed session API (`sendOpenCodeMessage`), which
 * reports whether the message steered the live turn or started a new one.
 */

import type { SubagentResult } from "@/agent/subagents";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import {
  createExternalCodingAgentConfig,
  type ExternalCodingAgentType,
  NATIVE_SESSION_SOURCES,
  parseExternalCodingAgentId,
  runExternalCodingAgent,
} from "./external-coding-agent";
import {
  captureNativeSession,
  reportNativeSessionCaptureFailure,
} from "./native-session-capture";
import {
  type OpenCodeMessageReceipt,
  sendOpenCodeMessage,
} from "./opencode-session";
import {
  type SpawnBackgroundSubagentTaskResult,
  spawnBackgroundSubagentTask,
} from "./task";

interface FollowupScope {
  agentId: string;
  conversationId: string;
}

/**
 * Same receipt shape as a background spawn, plus how an OpenCode message
 * landed. `steered` folds the text into the turn that is already running: the
 * task created at launch still owns completion, so this receipt reports no
 * new task rather than inventing one.
 */
export interface ExternalFollowupTaskResult
  extends SpawnBackgroundSubagentTaskResult {
  mode: OpenCodeMessageReceipt["mode"];
}

/** Injection seam: tests pin the OpenCode receipt without a live server. */
export interface ExternalFollowupDependencies {
  sendOpenCodeMessage?: typeof sendOpenCodeMessage;
  trackExternalFollowup?: typeof trackExternalFollowupCompletion;
}

/** Capture whichever native transcript this worker writes; OpenCode's is a no-op. */
function captureFollowupSession(
  agentId: string,
  parentScope: FollowupScope,
): void {
  const target = parseExternalCodingAgentId(agentId);
  if (!target) return;
  const source = NATIVE_SESSION_SOURCES[target.type];
  void captureNativeSession(source, target.sessionId, parentScope).catch(
    (error) =>
      reportNativeSessionCaptureFailure(source, target.sessionId, error),
  );
}

export function trackExternalFollowupCompletion(args: {
  type: ExternalCodingAgentType;
  agentId: string;
  message: string;
  parentScope: FollowupScope;
  completion: Promise<SubagentResult>;
  interrupt: () => Promise<void>;
}): SpawnBackgroundSubagentTaskResult {
  return spawnBackgroundSubagentTask({
    subagentType: args.type,
    config: createExternalCodingAgentConfig(args.type),
    prompt: args.message,
    description: `Continue ${args.type} session`,
    existingAgentId: args.agentId,
    parentScope: args.parentScope,
    deps: {
      spawnSubagentImpl: async (
        _type,
        _prompt,
        _exactModelHandle,
        _subagentId,
        signal,
      ) => {
        const interrupt = () => void args.interrupt().catch(() => undefined);
        signal?.addEventListener("abort", interrupt, { once: true });
        if (signal?.aborted) interrupt();
        try {
          return await args.completion;
        } finally {
          signal?.removeEventListener("abort", interrupt);
          captureFollowupSession(args.agentId, args.parentScope);
        }
      },
    },
  });
}

async function spawnOpenCodeFollowup(
  args: { agentId: string; message: string; parentScope: FollowupScope },
  sessionId: string,
  deps: ExternalFollowupDependencies,
): Promise<ExternalFollowupTaskResult> {
  let receipt: OpenCodeMessageReceipt;
  try {
    receipt = await (deps.sendOpenCodeMessage ?? sendOpenCodeMessage)({
      sessionId,
      prompt: args.message,
      parentAgentId: args.parentScope.agentId,
      cwd: getCurrentWorkingDirectory(),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`OpenCode follow-up for ${args.agentId} failed: ${reason}`);
  }
  if (receipt.mode === "steered") {
    return {
      mode: "steered",
      taskId: "",
      outputFile: "",
      subagentId: "",
      abort: () => undefined,
    };
  }
  if (!receipt.completion || !receipt.interrupt) {
    throw new Error(
      `OpenCode follow-up for ${args.agentId} returned an incomplete new-turn receipt`,
    );
  }
  const track = deps.trackExternalFollowup ?? trackExternalFollowupCompletion;
  return {
    ...track({
      type: "opencode",
      agentId: args.agentId,
      message: args.message,
      parentScope: args.parentScope,
      completion: receipt.completion,
      interrupt: receipt.interrupt,
    }),
    mode: "new_turn",
  };
}

/**
 * Resume an external worker for one more message. A Claude Code / Codex
 * follow-up re-runs the worker as a new CLI turn; an OpenCode follow-up either
 * steers the live turn or starts a new turn on the same session.
 */
export async function spawnExternalCodingAgentFollowup(
  args: { agentId: string; message: string; parentScope: FollowupScope },
  deps: ExternalFollowupDependencies = {},
): Promise<ExternalFollowupTaskResult> {
  const target = parseExternalCodingAgentId(args.agentId);
  if (!target) {
    throw new Error(`Invalid external coding agent ID: ${args.agentId}`);
  }
  if (target.type === "opencode") {
    return spawnOpenCodeFollowup(args, target.sessionId, deps);
  }
  let outputFile = "";
  const task = spawnBackgroundSubagentTask({
    subagentType: target.type,
    config: createExternalCodingAgentConfig(target.type),
    prompt: args.message,
    description: `Continue ${target.type} session`,
    parentScope: args.parentScope,
    onOutputFile: (file) => {
      outputFile = file;
    },
    deps: {
      spawnSubagentImpl: async (
        _type,
        prompt,
        _exactModelHandle,
        _subagentId,
        signal,
      ) =>
        runExternalCodingAgent({
          type: target.type,
          prompt,
          parentAgentId: args.parentScope.agentId,
          parentConversationId: args.parentScope.conversationId,
          resumeSessionId: target.sessionId,
          cwd: getCurrentWorkingDirectory(),
          signal,
          outputFile,
        }),
    },
  });
  return { ...task, mode: "new_turn" };
}
