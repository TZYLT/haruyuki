import { afterEach, describe, expect, test } from "bun:test";
import { runWithRuntimeContext } from "@/runtime-context";
import type { ScriptToolScope } from "@/tools/script-tool-scope";
import {
  deferToolContextRelease,
  isToolContextRetained,
} from "@/tools/tool-context-retention";
import type { WorkflowToolResult } from "@/tools/workflow/types";
import {
  runScriptMonitor,
  type ScriptMonitor,
  type ScriptMonitorDeps,
  type ScriptMonitorHooks,
} from "./monitor-script";
import { backgroundProcesses } from "./process_manager";

const originalApiKey = process.env.LETTA_API_KEY;

interface RecordedEvent {
  taskId: string;
  event: string;
}

interface Harness {
  hooks: ScriptMonitorHooks;
  written: string[];
  queued: RecordedEvent[];
  finished: Array<{ status: string; exitCode: number | null }>;
  writtenText(): string;
  queuedText(): string;
}

function createHarness(): Harness {
  const written: string[] = [];
  const queued: RecordedEvent[] = [];
  const finished: Array<{ status: string; exitCode: number | null }> = [];
  const hooks: ScriptMonitorHooks = {
    createOutput: () => ({
      append: (text: string) => {
        written.push(text);
        return true;
      },
    }),
    queueEvent: ({ taskId, event }) => {
      queued.push({ taskId, event });
    },
    markFinished: (_taskId, processState, status, exitCode) => {
      // The real hook sets these; the fake mirrors it so the module's own
      // "already finished" guard is exercised.
      processState.status = status;
      processState.exitCode = exitCode;
      finished.push({ status, exitCode });
    },
    timeoutEvent: (timeoutMs) =>
      `[Monitor timed out after ${timeoutMs}ms — re-arm if needed.]`,
  };
  return {
    hooks,
    written,
    queued,
    finished,
    writtenText: () => written.join(""),
    queuedText: () => queued.map((entry) => entry.event).join("\n"),
  };
}

function createFakeScope(calls: string[] = []): ScriptToolScope {
  const tool = { name: "Read", description: "Read a file" };
  return {
    listTools: () => [tool],
    describeTool: () => tool,
    callTool: async (name: string): Promise<WorkflowToolResult> => {
      calls.push(name);
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
}

/** Production defaults except the seams that would touch disk or a manager. */
function createDeps(overrides: ScriptMonitorDeps = {}): ScriptMonitorDeps {
  return {
    nextMonitorId: () => "monitor_script_test",
    createOutputFile: () => "monitor-script-test.log",
    createScope: () => createFakeScope(),
    ...overrides,
  };
}

async function start(
  harness: Harness,
  deps: ScriptMonitorDeps,
  args: Partial<Parameters<typeof runScriptMonitor>[0]> = {},
  toolContextId = "ctx-monitor-script",
): Promise<ScriptMonitor> {
  return runWithRuntimeContext({ toolContextId }, () =>
    runScriptMonitor(
      {
        description: "script test",
        script: "return 'done'",
        timeout_ms: 60_000,
        persistent: true,
        ...args,
      },
      harness.hooks,
      deps,
    ),
  );
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for monitor script state");
    }
    await Bun.sleep(5);
  }
}

afterEach(() => {
  for (const processState of backgroundProcesses.values()) {
    processState.completionNotificationSuppressed = true;
    try {
      processState.process.kill("SIGKILL");
    } catch {
      // The source already ended.
    }
  }
  backgroundProcesses.clear();
  if (originalApiKey === undefined) {
    delete process.env.LETTA_API_KEY;
  } else {
    process.env.LETTA_API_KEY = originalApiKey;
  }
});

describe("script monitor", () => {
  test("runs one script that sleeps, emits, and returns", async () => {
    const harness = createHarness();
    const monitor = await start(
      harness,
      createDeps(),
      {
        script:
          'await sleep(10); emit({ event: "tick", n: 1 }); return "done";',
      },
      "ctx-script-run",
    );

    await waitFor(() => harness.finished.length > 0);
    expect(harness.finished).toEqual([{ status: "completed", exitCode: 0 }]);
    expect(backgroundProcesses.get(monitor.taskId)?.status).toBe("completed");

    // One emit, one event: batching must not split or duplicate it, and the
    // deadline must not add a timeout event.
    expect(harness.queued).toHaveLength(1);
    expect(harness.queuedText()).toContain('"event":"tick"');
    expect(harness.queuedText()).toContain('"n":1');
    expect(harness.queuedText()).not.toContain("timed out");

    // The output file keeps both the emitted event and the return value.
    const written = harness.writtenText();
    expect(written).toContain('{"event":"tick","n":1}');
    expect(written).toContain("[result] done");
  });

  test("a persistent monitor ignores its deadline", async () => {
    const harness = createHarness();
    await start(
      harness,
      createDeps(),
      {
        timeout_ms: 5,
        persistent: true,
        script: 'await sleep(30); emit("persisted"); return "done";',
      },
      "ctx-script-persistent",
    );

    await waitFor(() => harness.finished.length > 0);
    expect(harness.finished).toEqual([{ status: "completed", exitCode: 0 }]);
    expect(harness.queuedText()).toContain("persisted");
    expect(harness.writtenText()).not.toContain("timeout");
  });

  test("the deadline reports once and finishes the monitor as failed", async () => {
    const harness = createHarness();
    await start(
      harness,
      createDeps(),
      {
        timeout_ms: 20,
        persistent: false,
        script: "await sleep(5000); return 1;",
      },
      "ctx-script-timeout",
    );

    await waitFor(() => harness.finished.length > 0);
    expect(harness.finished).toEqual([{ status: "failed", exitCode: null }]);
    expect(harness.queuedText()).toContain("Monitor timed out after 20ms");
    // The pending sleep rejected with the abort reason, so the run settled.
    expect(harness.writtenText()).toContain("[error] timeout after 20ms");

    await Bun.sleep(30);
    expect(harness.finished).toHaveLength(1);
  });

  test("a launch-time throw releases the retained tool context", async () => {
    const harness = createHarness();
    // `createScope` throwing was the only failure the retention release covered;
    // the output-file step runs after `retainToolContext` too, and a full disk
    // there used to strand the turn's tool snapshot forever.
    const contextId = "ctx-script-launch-fail";
    const released: string[] = [];
    await expect(
      start(
        harness,
        createDeps({
          releaseToolContext: (id) => released.push(id),
          createOutputFile: () => {
            throw new Error("ENOSPC: no space left on device");
          },
        }),
        { persistent: true, timeout_ms: 0 },
        contextId,
      ),
    ).rejects.toThrow("ENOSPC");

    expect(isToolContextRetained(contextId)).toBe(false);
    // Nothing was deferred, so no releaser ran; the holder count is what leaked.
    expect(released).toEqual([]);
  });

  test("a launch-time throw after a deferred release still stops retaining", async () => {
    const harness = createHarness();
    const contextId = "ctx-script-launch-fail-deferred";
    const released: string[] = [];
    // The turn ends while `createOutputFile` is failing, so the release is
    // deferred; the failed launch must still let it through.
    let deferred = false;
    await expect(
      start(
        harness,
        createDeps({
          releaseToolContext: (id) => released.push(id),
          createOutputFile: () => {
            deferred = deferToolContextRelease(contextId);
            throw new Error("ENOSPC: no space left on device");
          },
        }),
        { persistent: true, timeout_ms: 0 },
        contextId,
      ),
    ).rejects.toThrow("ENOSPC");

    expect(deferred).toBe(true);
    expect(isToolContextRetained(contextId)).toBe(false);
    expect(released).toEqual([contextId]);
  });

  test("TaskStop rejects the pending sleep and releases the tool context", async () => {
    const harness = createHarness();
    const contextId = "ctx-script-abort";
    const released: string[] = [];
    let pendingSleep: ((ms: unknown) => Promise<void>) | undefined;
    const monitor = await start(
      harness,
      createDeps({
        releaseToolContext: (id) => released.push(id),
        runScript: async (options) => {
          pendingSleep = options.globals?.sleep as typeof pendingSleep;
          // Never settles: the monitor's own stop is what ends it.
          await new Promise(() => {});
        },
      }),
      { persistent: true, timeout_ms: 0 },
      contextId,
    );
    expect(isToolContextRetained(contextId)).toBe(true);
    // The launching turn asks to release the context the monitor still holds.
    expect(deferToolContextRelease(contextId)).toBe(true);

    // TaskStop (killBackgroundProcess) finalizes the entry, then kills it.
    const processState = backgroundProcesses.get(monitor.taskId);
    if (!processState) throw new Error("monitor entry missing");
    processState.status = "failed";
    processState.completionNotificationSuppressed = true;
    processState.process.kill("SIGTERM");

    await waitFor(() => !isToolContextRetained(contextId));
    expect(released).toEqual([contextId]);
    expect(processState.status).toBe("failed");
    // The stop is not re-finalized: TaskStop already owns that.
    expect(harness.finished).toHaveLength(0);
    expect(harness.writtenText()).toContain("Monitor stopped via TaskStop");

    expect(pendingSleep).toBeDefined();
    await expect(pendingSleep?.(10)).rejects.toThrow(
      "Monitor stopped via TaskStop",
    );
  });

  test("rate limits tool calls and refills the bucket over time", async () => {
    const harness = createHarness();
    const calls: string[] = [];
    let clock = 1_000_000;
    await start(
      harness,
      createDeps({
        now: () => clock,
        createScope: () => createFakeScope(calls),
        runScript: async (options) => {
          let firstError = "";
          for (let index = 0; index < 125; index += 1) {
            try {
              await options.callTool?.("Read", {});
            } catch (error) {
              firstError = error instanceof Error ? error.message : "";
              break;
            }
          }
          // One refill window buys exactly one more call.
          clock += 500;
          let refilled = 0;
          for (let index = 0; index < 2; index += 1) {
            try {
              await options.callTool?.("Read", {});
              refilled += 1;
            } catch {
              // Back at the limit.
            }
          }
          return `${firstError} / refilled=${refilled}`;
        },
      }),
      { persistent: true, timeout_ms: 0 },
      "ctx-script-rate",
    );

    await waitFor(() => harness.finished.length > 0);
    expect(calls).toHaveLength(121);
    const written = harness.writtenText();
    expect(written).toContain(
      "Monitor script exceeded 2 tool calls per second",
    );
    expect(written).toContain("refilled=1");
  });

  test("truncates the result at 30k characters", async () => {
    const harness = createHarness();
    await start(
      harness,
      createDeps(),
      { script: "return 'y'.repeat(40000)" },
      "ctx-script-truncate",
    );

    await waitFor(() => harness.finished.length > 0);
    const written = harness.writtenText();
    expect(written.match(/y/g)).toHaveLength(30_000);
    expect(written).toContain("[truncated at 30000 characters]");
  });

  test("scrubs the ambient API key out of events, results and errors", async () => {
    const secret = "sk-monitor-script-secret-value";
    process.env.LETTA_API_KEY = secret;
    const harness = createHarness();
    await start(
      harness,
      createDeps(),
      {
        args: { secret },
        script:
          'emit("token is " + args.secret); throw new Error("leaked " + args.secret);',
      },
      "ctx-script-secrets",
    );

    await waitFor(() => harness.finished.length > 0);
    expect(harness.finished).toEqual([{ status: "failed", exitCode: 1 }]);
    for (const text of [harness.writtenText(), harness.queuedText()]) {
      expect(text).not.toContain(secret);
      expect(text).toContain("LETTA_API_KEY=<REDACTED>");
    }
  });
});
