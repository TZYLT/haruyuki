/**
 * The Monitor's script source (U-26): one resident JavaScript watch loop.
 *
 * It runs once for the monitor's lifetime, driving itself through `emit(payload)`
 * (raise a monitor event) and `sleep(ms)` (wait without holding the loop open),
 * with the invoking turn's `tools`, `log` and `args` alongside. Returning ends
 * it as completed, throwing ends it as failed, and the deadline or a TaskStop
 * ends it early. Emitted events are batched and rate limited by the event
 * stream; the output file keeps the full record.
 *
 * Hooks are passed in because monitor.ts imports this module; deps are the test
 * seam, so a test never starts a process or uses disk.
 */

import { getRuntimeContext } from "@/runtime-context";
import {
  createScriptToolScope,
  type ScriptToolScope,
  type ScriptToolScopeOptions,
} from "@/tools/script-tool-scope";
import {
  captureSecretRedactions,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import {
  releaseRetainedToolContext,
  retainToolContext,
} from "@/tools/tool-context-retention";
import type { WorkflowToolCaller } from "@/tools/workflow/types";
import { executeToolScript } from "@/tools/workflow/workflow-engine";
import { resolveNotificationScope } from "@/utils/task-notifications";
import { createMonitorEventStream } from "./monitor-event-stream";
import {
  assertBackgroundProcessCapacity,
  type BackgroundProcess,
  backgroundProcesses,
  createBackgroundOutputFile,
  getNextMonitorId,
  notifyBackgroundProcessStateChanged,
  unrefTimer,
} from "./process_manager";

// A watch runs for up to an hour, so the per-run cap that guards a one-shot
// script would end healthy work. Bound the rate instead: bursts up to the
// bucket, then two calls per second.
const TOOL_CALL_BURST = 120;
const TOOL_CALL_REFILL_MS = 500;
const TOOL_CALLS_PER_SECOND = 1000 / TOOL_CALL_REFILL_MS;
const MAX_RESULT_CHARS = 30_000;
// The scope counts calls for the monitor's whole lifetime; the bucket and the
// 200-call per-run backstop bound the rate, so this is only a ceiling.
const SCOPE_TOOL_CALLS = 100_000;
type Timer = ReturnType<typeof setTimeout>;

export interface ScriptMonitorArgs {
  description: string;
  /** Plain JavaScript, run once for the monitor's lifetime. */
  script: string;
  /** Value exposed to the script as the `args` global. */
  args?: unknown;
  /** Ignored when `persistent` is true. */
  timeout_ms: number;
  persistent: boolean;
  parentScope?: { agentId: string; conversationId: string };
}

/** Helpers owned by monitor.ts, passed in to keep the module graph acyclic. */
export interface ScriptMonitorHooks {
  createOutput(path: string): { append(text: string): boolean };
  queueEvent(params: {
    taskId: string;
    event: string;
    scope: ReturnType<typeof resolveNotificationScope>;
    secrets: Readonly<Record<string, string>>;
  }): void;
  markFinished(
    taskId: string,
    processState: BackgroundProcess,
    status: "completed" | "failed",
    exitCode: number | null,
  ): void;
  timeoutEvent(timeoutMs: number): string;
}

/** The engine options a monitor passes, including its two script globals. */
export type ScriptMonitorRun = typeof executeToolScript;

/** Test seams. Production callers pass none: the defaults are the real modules. */
export interface ScriptMonitorDeps {
  runScript?: ScriptMonitorRun;
  createScope?: (options: ScriptToolScopeOptions) => ScriptToolScope;
  createOutputFile?: (taskId: string) => string;
  nextMonitorId?: () => string;
  /** Runs a release retention deferred; the launcher must supply it. */
  releaseToolContext?: (contextId: string) => void;
  now?: () => number;
  setTimeout?: (callback: () => void, ms: number) => Timer;
  clearTimeout?: (timer: Timer) => void;
}

/** What the launch hands back; the monitor itself runs in the background. */
export interface ScriptMonitor {
  taskId: string;
  outputFile: string;
}

/** A signal that never aborts; the run's stop is driven by the abort race. */
const NEVER_ABORTED = new AbortController().signal;

function truncate(text: string): string {
  return text.length <= MAX_RESULT_CHARS
    ? text
    : `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated at ${MAX_RESULT_CHARS} characters]`;
}

/** A string is the event text; anything else is JSON, so payload meta survives. */
function eventText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload) ?? String(payload);
  } catch {
    return String(payload);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatResult(value: unknown, scrub: (text: string) => string): string {
  if (value === undefined) return "The script returned without a value.";
  try {
    const text =
      typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    return truncate(scrub(text));
  } catch (error) {
    return `The script returned a value that is not JSON-serializable: ${String(error)}`;
  }
}

/**
 * `sleep(ms)` that wakes on abort with the abort reason (the script unwinds); a
 * later call parks, so a catch-all script cannot spin on microtasks.
 */
function createSleep(signal: AbortSignal): (ms: unknown) => Promise<void> {
  let wokeForAbort = false;
  return (ms) => {
    const delay = Number(ms);
    if (!Number.isFinite(delay) || delay < 0) {
      return Promise.reject(
        new Error("sleep(ms) needs a non-negative number."),
      );
    }
    if (signal.aborted) {
      if (wokeForAbort) return new Promise<never>(() => {});
      wokeForAbort = true;
      return Promise.reject(signal.reason);
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        wokeForAbort = true;
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, delay);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
}

function rateLimitToolCalls(
  call: WorkflowToolCaller,
  isActive: () => boolean,
  now: () => number,
): WorkflowToolCaller {
  let tokens = TOOL_CALL_BURST;
  let refilledAt = now();
  return (toolName, toolArgs) => {
    // After stop, park instead of rejecting: a catch-all script would spin.
    if (!isActive()) return new Promise<never>(() => {});
    const refill = Math.floor((now() - refilledAt) / TOOL_CALL_REFILL_MS);
    if (refill > 0) {
      tokens = Math.min(TOOL_CALL_BURST, tokens + refill);
      refilledAt += refill * TOOL_CALL_REFILL_MS;
    }
    if (tokens === 0) {
      throw new Error(
        `Monitor script exceeded ${TOOL_CALLS_PER_SECOND} tool calls per second; poll less.`,
      );
    }
    tokens -= 1;
    return call(toolName, toolArgs);
  };
}

/**
 * Starts a script monitor over the launching turn's tool scope and returns once
 * it is running; the outcome arrives through `hooks.markFinished`. Throws with
 * no tool context: a script that can call nothing is a launch-time mistake.
 */
export async function runScriptMonitor(
  args: ScriptMonitorArgs,
  hooks: ScriptMonitorHooks,
  deps: ScriptMonitorDeps = {},
): Promise<ScriptMonitor> {
  const runScript = deps.runScript ?? executeToolScript;
  const createScope = deps.createScope ?? createScriptToolScope;
  const createOutputFile = deps.createOutputFile ?? createBackgroundOutputFile;
  const nextMonitorId = deps.nextMonitorId ?? getNextMonitorId;
  const cancel = deps.clearTimeout ?? clearTimeout;

  assertBackgroundProcessCapacity();
  const toolContextId = getRuntimeContext()?.toolContextId ?? null;
  if (!toolContextId) {
    throw new Error("A script Monitor needs the turn's tool context.");
  }
  // The launching turn may release its context long before the loop ends.
  retainToolContext(toolContextId);
  /** Drops this run's retention; a release deferred meanwhile runs now. */
  const releaseHolder = (): void => {
    if (releaseRetainedToolContext(toolContextId)) {
      deps.releaseToolContext?.(toolContextId);
    }
  };

  // Everything up to the armed monitor below can throw: a full disk while
  // creating the output file, an output writer that refuses its path. A throw
  // there must release the retention taken just above, or the store keeps a
  // turn's tool snapshot alive for a monitor that never ran.
  let scope: ScriptToolScope;
  let taskId: string;
  let outputFile: string;
  let output: { append(text: string): boolean };
  try {
    scope = createScope({
      toolContextId,
      agentId: args.parentScope?.agentId,
      maxToolCalls: SCOPE_TOOL_CALLS,
    });
    taskId = nextMonitorId();
    outputFile = createOutputFile(taskId);
    output = hooks.createOutput(outputFile);
  } catch (error) {
    releaseHolder();
    throw error;
  }
  const notificationScope = resolveNotificationScope(args.parentScope);
  const secrets = captureSecretRedactions(
    {},
    args.parentScope?.agentId ?? getRuntimeContext()?.agentId ?? undefined,
  );
  const scrub = (text: string): string => scrubSecretsFromString(text, secrets);
  const controller = new AbortController();

  let settled = false;
  let timeoutTimer: Timer | undefined;
  let processState: BackgroundProcess;

  const finish = (status: "completed" | "failed", detail: string): void => {
    if (settled) return;
    settled = true;
    if (timeoutTimer !== undefined) cancel(timeoutTimer);
    events.finish();
    output.append(
      `\n[${status === "completed" ? "result" : "error"}] ${detail}\n`,
    );
    releaseHolder();
    if (processState.status !== "running") return;
    hooks.markFinished(
      taskId,
      processState,
      status,
      status === "completed" ? 0 : 1,
    );
  };

  /** Ends a still-running monitor early; the run's rejection reports it. */
  const stopEarly = (reason: string, note?: string): void => {
    if (settled || processState.status !== "running") return;
    processState.completionNotificationSuppressed = true;
    if (note) output.append(note);
    hooks.markFinished(taskId, processState, "failed", null);
    controller.abort(new Error(reason));
  };

  const events = createMonitorEventStream({
    emit(event) {
      hooks.queueEvent({ taskId, event, scope: notificationScope, secrets });
    },
    stopSource() {
      stopEarly("output rate too high", "\n[stopped: output rate too high]\n");
    },
  });
  processState = {
    process: {
      kill() {
        events.cancel();
        controller.abort(new Error("Monitor stopped via TaskStop"));
      },
    },
    command: `script: ${(args.script.trim().split("\n")[0] ?? "").slice(0, 80)}`,
    status: "running",
    exitCode: null,
    startTime: new Date(),
    outputFile,
    runtimeScope: notificationScope,
    kind: "monitor",
    monitorSource: "script",
    description: args.description,
    persistent: args.persistent,
    secrets,
  };
  backgroundProcesses.set(taskId, processState);
  notifyBackgroundProcessStateChanged(notificationScope);

  const emit = (payload: unknown): void => {
    if (settled) return;
    const text = truncate(scrub(eventText(payload)));
    if (!text.trim()) return;
    if (!output.append(`${text}\n`)) {
      stopEarly("output file write failed");
      return;
    }
    events.onData(`${text}\n`);
  };

  const run = runScript({
    script: args.script,
    args: args.args,
    // Stop is driven by the abort race below. The engine's own signal path
    // would reject calls (a catch-all script then spins); the rate wrapper
    // parks them, and `sleep` is what wakes the script up.
    signal: NEVER_ABORTED,
    callTool: rateLimitToolCalls(
      scope.callTool,
      () => !controller.signal.aborted,
      deps.now ?? Date.now,
    ),
    listTools: scope.listTools,
    builtinToolNames: scope.listTools().map((tool) => tool.name),
    onProgress: (progress) => {
      if (progress.kind !== "log" || settled) return;
      output.append(`${scrub(progress.message)}\n`);
    },
    globals: { emit, sleep: createSleep(controller.signal) },
  });
  // The race observes the run; this only silences a rejection after the stop.
  void run.catch(() => {});

  const stopped = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true },
    );
  });
  void Promise.race([run, stopped]).then(
    (value) => finish("completed", formatResult(value, scrub)),
    (error: unknown) => finish("failed", scrub(messageOf(error))),
  );

  if (!args.persistent && args.timeout_ms > 0) {
    // "No timeout" must not schedule at all: `setTimeout(fn, 0)` fires next tick.
    const schedule = deps.setTimeout ?? ((cb, ms) => setTimeout(cb, ms));
    timeoutTimer = schedule(() => {
      if (settled || processState.status !== "running") return;
      events.finish();
      hooks.queueEvent({
        taskId,
        event: hooks.timeoutEvent(args.timeout_ms),
        scope: notificationScope,
        secrets,
      });
      stopEarly(`timeout after ${args.timeout_ms}ms`);
    }, args.timeout_ms);
    unrefTimer(timeoutTimer);
  }

  return { taskId, outputFile };
}
