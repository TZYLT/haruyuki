/**
 * CodeMode (U-25): run one short, plain-JavaScript script over the invoking
 * turn's tools — no Workflow metadata, no subagents, no model calls.
 *
 * A script sees `tools` (`call` / `list` / `describe`), `log` and `args`, and
 * nothing else; the engine (`executeToolScript`) owns that context. Which tools
 * are visible, and whether a call is allowed, belongs to `createScriptToolScope`:
 * an `ask` decision fails instead of prompting, because the script is already
 * running and no approval prompt is open for a call it makes mid-flight. The
 * description says so; this module only carries the failure through as an
 * `is_error` result instead of throwing into the host.
 *
 * Foreground runs mirror Bash: wait briefly for the script to settle, then
 * yield a background task whose completion arrives as a task notification.
 * `run_in_background` skips the wait and returns the task immediately.
 *
 * The scope arrives as a value (`scriptToolScope` in the invocation args), not
 * through an import: `script-tool-scope.ts` reads the tool execution context out
 * of `tools/manager.ts`, so importing it here would make
 * `manager -> tool-definitions -> impl/code-mode -> script-tool-scope -> manager`
 * circular. The manager builds the scope for CodeMode and hands the result down.
 */

import { rmSync } from "node:fs";
import { INTERRUPTED_BY_USER } from "@/constants";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { formatWorkflowDuration } from "@/tools/workflow/format-stats";
import type {
  WorkflowToolInfo,
  WorkflowToolResult,
} from "@/tools/workflow/types";
import { executeToolScript } from "@/tools/workflow/workflow-engine";
import {
  addToMessageQueue,
  isQueueBridgeConnected,
} from "@/utils/message-queue-bridge";
import {
  formatTaskNotification,
  resolveNotificationScope,
} from "@/utils/task-notifications";
import {
  appendToOutputFile,
  assertBackgroundProcessCapacity,
  type BackgroundProcess,
  backgroundProcesses,
  createBackgroundOutputFile,
  getNextCodeModeId,
  notifyBackgroundProcessStateChanged,
  scheduleBackgroundProcessCleanup,
  scrubCompletedBackgroundOutput,
} from "./process_manager.js";

/**
 * The part of a script scope a run needs. Declared structurally so the manager
 * can pass one down without this module importing `script-tool-scope.ts` (see
 * the module comment); `createScriptToolScope`'s result satisfies it as-is.
 */
export interface CodeModeToolScope {
  listTools(): WorkflowToolInfo[];
  callTool(name: string, args?: unknown): Promise<WorkflowToolResult>;
}

export interface CodeModeArgs {
  code: string;
  args?: unknown;
  run_in_background?: boolean;
  /** The invoking turn's script tool scope, injected by the manager. */
  scriptToolScope?: CodeModeToolScope;
  parentScope?: { agentId: string; conversationId: string };
  signal?: AbortSignal;
  /** Test-only override; not exposed in the CodeMode tool schema. */
  foregroundYieldMs?: number;
}

export interface CodeModeResult {
  content: string;
  status: "success" | "error";
  taskId?: string;
  outputFile?: string;
}

/**
 * Test seams. Production callers pass none: the defaults are the real modules,
 * so the tool's behavior is pinned without a module mock.
 */
export interface CodeModeDeps {
  runScriptImpl: typeof executeToolScript;
  addToMessageQueueImpl: typeof addToMessageQueue;
  isQueueBridgeConnectedImpl: typeof isQueueBridgeConnected;
  createBackgroundOutputFileImpl: typeof createBackgroundOutputFile;
  assertBackgroundProcessCapacityImpl: typeof assertBackgroundProcessCapacity;
  scheduleBackgroundProcessCleanupImpl: typeof scheduleBackgroundProcessCleanup;
  notifyBackgroundProcessStateChangedImpl: typeof notifyBackgroundProcessStateChanged;
}

// Match Bash and exec_command's foreground yield.
const DEFAULT_FOREGROUND_YIELD_MS = 10_000;
/** A notification body stays small; the output file keeps the full result. */
const MAX_NOTIFICATION_RESULT_CHARS = 30_000;

type Outcome = { ok: true; text: string } | { ok: false; error: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncateResult(text: string): string {
  if (text.length <= MAX_NOTIFICATION_RESULT_CHARS) return text;
  const notice =
    "\n\n[CodeMode result truncated. Read the task output file for the full value.]";
  const kept = MAX_NOTIFICATION_RESULT_CHARS - notice.length;
  return `${text.slice(0, kept)}${notice}`;
}

/**
 * The foreground yield timer. It stays ref'd on purpose: Bun does not fire an
 * unref'd timer when nothing else holds the loop open, and a script whose only
 * pending work is a promise (`await new Promise(() => {})`) has no handle to
 * hold it, so an unref'd timer never resolves the race — the process hangs
 * instead of yielding to a task. The caller clears the timer as soon as the
 * script settles, so a short script never waits on it.
 */
function startYieldTimer(ms: number): {
  promise: Promise<"yield">;
  clear: () => void;
} {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<"yield">((resolve) => {
    const timer = setTimeout(() => resolve("yield"), Math.max(0, ms));
    handle = timer;
  });
  return {
    promise,
    clear: () => {
      if (handle !== undefined) clearTimeout(handle);
    },
  };
}

/**
 * Runs `code` over the invoking turn's tools. Never throws for a script,
 * permission or syntax failure: every one comes back as an `is_error` result
 * whose text is the engine's own message.
 */
export async function code_mode(
  args: CodeModeArgs,
  deps?: Partial<CodeModeDeps>,
): Promise<CodeModeResult> {
  const runScript = deps?.runScriptImpl ?? executeToolScript;
  const addToQueue = deps?.addToMessageQueueImpl ?? addToMessageQueue;
  const isQueueConnected =
    deps?.isQueueBridgeConnectedImpl ?? isQueueBridgeConnected;
  const createOutputFile =
    deps?.createBackgroundOutputFileImpl ?? createBackgroundOutputFile;
  const assertCapacity =
    deps?.assertBackgroundProcessCapacityImpl ??
    assertBackgroundProcessCapacity;
  const scheduleCleanup =
    deps?.scheduleBackgroundProcessCleanupImpl ??
    scheduleBackgroundProcessCleanup;
  const notifyStateChanged =
    deps?.notifyBackgroundProcessStateChangedImpl ??
    notifyBackgroundProcessStateChanged;

  const {
    run_in_background = false,
    signal,
    foregroundYieldMs = DEFAULT_FOREGROUND_YIELD_MS,
  } = args;
  const code = typeof args.code === "string" ? args.code : "";
  if (!code.trim()) {
    return {
      content:
        "Provide a non-empty JavaScript function body in `code`. Scripts are plain JavaScript, not TypeScript.",
      status: "error",
    };
  }
  const scope = args.scriptToolScope;
  if (!scope) {
    return {
      content:
        "CodeMode is not wired to the invoking turn's tool snapshot, so this script has no tools to call.",
      status: "error",
    };
  }

  // The turn's signal stops the script only while the call is in the
  // foreground; once yielded, TaskStop aborts it.
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  if (!run_in_background) {
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
  }
  const detachAbort = () => signal?.removeEventListener("abort", forwardAbort);

  let taskId: string;
  let outputFile: string;
  try {
    assertCapacity();
    taskId = getNextCodeModeId();
    outputFile = createOutputFile(taskId);
  } catch (error) {
    detachAbort();
    return { content: messageOf(error), status: "error" };
  }

  const firstLine = code.trim().split("\n")[0] ?? "";
  const processState: BackgroundProcess = {
    process: {
      kill() {
        controller.abort(new Error("CodeMode script stopped."));
      },
    },
    command: `CodeMode: ${firstLine.slice(0, 80)}`,
    status: "running",
    exitCode: null,
    startTime: new Date(),
    outputFile,
    runtimeScope: args.parentScope,
  };
  backgroundProcesses.set(taskId, processState);
  // Resolve now: by completion the launching turn may be gone.
  const notificationScope = resolveNotificationScope(args.parentScope);

  const output: string[] = [];
  const settled: Promise<Outcome> = runScript({
    script: code,
    args: args.args,
    signal: controller.signal,
    callTool: scope.callTool,
    listTools: scope.listTools,
    builtinToolNames: scope.listTools().map((tool) => tool.name),
    onProgress: (event) => {
      if (event.kind !== "log") return;
      output.push(event.message);
      appendToOutputFile(outputFile, `${event.message}\n`);
    },
  })
    .then(
      (result): Outcome => {
        try {
          return { ok: true, text: JSON.stringify({ result, output }) };
        } catch (error) {
          return {
            ok: false,
            error: `Script result is not JSON-serializable: ${messageOf(error)}`,
          };
        }
      },
      (error: unknown): Outcome => ({
        ok: false,
        error: controller.signal.aborted
          ? "CodeMode script stopped."
          : messageOf(error),
      }),
    )
    .then((outcome) => {
      processState.status = outcome.ok ? "completed" : "failed";
      processState.exitCode = outcome.ok ? 0 : 1;
      appendToOutputFile(
        outputFile,
        outcome.ok
          ? `\n[result]\n${outcome.text}\n`
          : `\n[error] ${outcome.error}\n`,
      );
      scrubCompletedBackgroundOutput(processState);
      scheduleCleanup(taskId);
      return outcome;
    });

  // Background completions are announced exactly once, in Bash's shape.
  const notifyCompletion = (outcome: Outcome) => {
    notifyStateChanged(notificationScope);
    if (processState.completionNotificationSuppressed) return;
    const status = outcome.ok ? "completed" : "failed";
    const durationMs = Date.now() - (processState.startTime?.getTime() ?? 0);
    const body = scrubSecretsFromString(
      outcome.ok ? outcome.text : `CodeMode failed: ${outcome.error}`,
      {},
    );
    addToQueue({
      kind: "task_notification",
      text: formatTaskNotification({
        taskId,
        status,
        summary: `CodeMode script ${status} after ${formatWorkflowDuration(durationMs)}`,
        result: truncateResult(body),
        outputFile,
        usage: { durationMs },
      }),
      ...notificationScope,
    });
  };

  if (!run_in_background) {
    const timer = startYieldTimer(foregroundYieldMs);
    // Like Bash: a yielded script reports back only through a task
    // notification. One-shot headless runs have no queue consumer, so there
    // the script blocks until it settles.
    const first = isQueueConnected()
      ? await Promise.race([settled, timer.promise])
      : await settled;
    timer.clear();
    detachAbort();
    if (first !== "yield") {
      backgroundProcesses.delete(taskId);
      rmSync(outputFile, { force: true });
      if (first.ok) return { content: first.text, status: "success" };
      return {
        content: signal?.aborted ? INTERRUPTED_BY_USER : first.error,
        status: "error",
      };
    }
    void settled.then(notifyCompletion);
    notifyStateChanged(notificationScope);
    return {
      content: `CodeMode script is still running with task ID: ${taskId}\nOutput file: ${outputFile}\nYou will be notified when it completes. Do not poll unless you need intermediate output.`,
      status: "success",
      taskId,
      outputFile,
    };
  }

  void settled.then(notifyCompletion);
  notifyStateChanged(notificationScope);
  return {
    content: `CodeMode script running in background with ID: ${taskId}\nOutput file: ${outputFile}`,
    status: "success",
    taskId,
    outputFile,
  };
}
