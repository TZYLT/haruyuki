/**
 * Listener host runner tests (M2): the two prompt targets, both command tasks,
 * the run id reaching the queue item, and the ledger/run-log terminal write.
 *
 * Everything effectful is a seam the factory already takes: a throwaway
 * `HARUYUKI_HOME`, an in-memory listener runtime, `LocalListenerTransport`, a
 * stand-in `processQueuedTurn` that emits the listener's own `turn_finished`,
 * and injected conversation/command impls. No real backend is contacted.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { SessionStats } from "@/agent/stats";
import type { ScheduleTaskV2 } from "@/cron/cron-types";
import { getCronRunLogPath, readCronRunLogEntries } from "@/cron/run-log";
import type {
  ApprovalResultQueueItem,
  DequeuedBatch,
} from "@/queue/queue-runtime";
import { readUsageLedger } from "@/usage/ledger";
import {
  __testResetScheduledRunContext,
  peekScheduledRunContext,
} from "@/usage/scheduled-run-context";
import {
  ensureConversationQueueRuntime,
  getOrCreateScopedRuntime,
} from "@/websocket/listener/conversation-runtime";
import { createListenerCronRunner } from "@/websocket/listener/cron-host";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { getOrCreateConversationPermissionModeStateRef } from "@/websocket/listener/permission-mode";
import { scheduleQueuePump } from "@/websocket/listener/queue";
import {
  getOrCreateConversationRuntime,
  setActiveRuntime,
} from "@/websocket/listener/runtime";
import {
  bindScheduledTurnPermission,
  takeScheduledTurnPermissionState,
} from "@/websocket/listener/scheduled-turn-permission";
import { notifyStreamObservers } from "@/websocket/listener/stream-observers";
import { LocalListenerTransport } from "@/websocket/listener/transport";
import {
  type ListenerTurnLedgerPayload,
  recordListenerTurnUsage,
} from "@/websocket/listener/turn-usage-record";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerRuntime,
  StartListenerOptions,
} from "@/websocket/listener/types";

const TEST_DIR = path.join(import.meta.dir, "__cron_host_test_tmp__");
const originalHome = process.env.HARUYUKI_HOME;
const originalDisableScheduler = process.env.HARUYUKI_DISABLE_CRON_SCHEDULER;

const opts: StartListenerOptions = {
  connectionId: "conn-test",
  wsUrl: "wss://example.test/ws",
  deviceId: "device-test",
  connectionName: "cron-host-test",
  onConnected: () => {},
  onDisconnected: () => {},
  onError: () => {},
  onLog: () => {},
};

function task(overrides: Partial<ScheduleTaskV2> = {}): ScheduleTaskV2 {
  return {
    id: "aaaa1111",
    agentId: "agent-1",
    name: "Nightly",
    description: "test",
    type: "prompt",
    target: { kind: "existing", conversation_id: "conv-1" },
    payload: "hello",
    cron: "0 3 * * *",
    timezone: "UTC",
    recurring: true,
    scheduledFor: null,
    catchUp: false,
    permission: "unrestricted",
    timeoutMinutes: 30,
    waitMinutes: 10,
    status: "active",
    pausedReason: null,
    createdAt: "2026-10-28T00:00:00.000Z",
    lastFiredAt: null,
    fireCount: 0,
    lastRunAt: null,
    lastOutcome: null,
    lastReason: null,
    lastError: null,
    consecutiveFailures: 0,
    missedCount: 0,
    failedCount: 0,
    lastConsumedOccurrence: null,
    lease: null,
    jitterOffsetMs: 0,
    firedAt: null,
    missedAt: null,
    ...overrides,
  };
}

/** A turn processor that reports the listener's real terminal event. */
function terminalTurn(
  listener: ListenerRuntime,
  stopReason = "end_turn",
  usage?: Record<string, number>,
) {
  return async (queuedTurn: IncomingMessage, _batch: DequeuedBatch) => {
    notifyStreamObservers(
      listener,
      {
        type: "turn_finished",
        turn_id: "turn-1",
        stop_reason: stopReason,
        ...(usage ? { usage } : {}),
      },
      {
        agent_id: queuedTurn.agentId,
        conversation_id: queuedTurn.conversationId,
      },
    );
  };
}

let listener: ListenerRuntime;
const transport = new LocalListenerTransport();

beforeAll(() => {
  process.env.HARUYUKI_DISABLE_CRON_SCHEDULER = "1";
});

afterAll(() => {
  if (originalHome) process.env.HARUYUKI_HOME = originalHome;
  else delete process.env.HARUYUKI_HOME;
  if (originalDisableScheduler) {
    process.env.HARUYUKI_DISABLE_CRON_SCHEDULER = originalDisableScheduler;
  } else {
    delete process.env.HARUYUKI_DISABLE_CRON_SCHEDULER;
  }
});

afterEach(() => {
  // Deleted here, not only in `afterAll`: the queue pump's chained promise can
  // still touch the store on a microtask after the last assertion.
  if (existsSync(TEST_DIR)) {
    rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 3 });
  }
});

beforeEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.HARUYUKI_HOME = TEST_DIR;
  listener = createRuntime();
  setActiveRuntime(listener);
});

/**
 * One runner with every seam filled. `created` records conversations the runner
 * asked the backend for, so the `new` target's body is observable.
 */
function makeRunner(
  overrides: Partial<Parameters<typeof createListenerCronRunner>[0]> = {},
  terminal = terminalTurn(listener),
) {
  const created: unknown[] = [];
  const runner = createListenerCronRunner({
    transport,
    opts,
    processQueuedTurn: terminal,
    activeRuntime: () => listener,
    createConversation: async (body) => {
      created.push(body);
      return { id: "conv-new" };
    },
    // F10: the target lookup is a backend read; tests answer it explicitly.
    resolveExistingTarget: async () => "ok" as const,
    // The default seam runs the real crash recovery at host startup. These
    // tests do not isolate `HARUYUKI_HOME`, so a real recovery would read the
    // machine's harness home (docs/31 B rules); the seam is a no-op here.
    recoverStaleRuns: async () => ({ recovered: 0 }),
    now: () => Date.parse("2026-10-28T03:00:00.000Z"),
    pollIntervalMs: 5,
    ...overrides,
  });
  return { runner, created };
}

const signal = () => new AbortController().signal;

describe("listener cron runner: prompt tasks", () => {
  test("an existing target enqueues with the run id and finishes (M-13/C-19)", async () => {
    const seen: Array<{ runId?: string; conversationId?: string }> = [];
    const { runner, created } = makeRunner({
      processQueuedTurn: async (queuedTurn, batch) => {
        const item = batch.items[0];
        seen.push({
          runId: item && "runId" in item ? (item.runId as string) : undefined,
          conversationId: queuedTurn.conversationId,
        });
        await terminalTurn(listener)(queuedTurn, batch);
      },
    });

    const result = await runner.run({
      task: task(),
      runId: "run-42",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    expect(result.outcome).toBe("success");
    expect(result.conversationId).toBe("conv-1");
    expect(created).toHaveLength(0);
    expect(seen).toEqual([{ runId: "run-42", conversationId: "conv-1" }]);
  });

  test("a new target creates a visible conversation per run (Q-25)", async () => {
    const { runner, created } = makeRunner(
      { processQueuedTurn: terminalTurn(listener) },
      undefined,
    );
    const result = await runner.run({
      task: task({ target: { kind: "new", hidden: false } }),
      runId: "run-new",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    expect(result.outcome).toBe("success");
    expect(result.conversationId).toBe("conv-new");
    expect(created).toHaveLength(1);
    const body = created[0] as Record<string, unknown>;
    expect(body.agent_id).toBe("agent-1");
    expect(body.tags).toEqual(["origin:schedule"]);
    expect(body.hidden).toBeUndefined();
  });

  test("a hidden new target carries the hidden provenance", async () => {
    const { runner, created } = makeRunner({
      processQueuedTurn: terminalTurn(listener),
    });
    await runner.run({
      task: task({ target: { kind: "new", hidden: true } }),
      runId: "run-hidden",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });
    expect((created[0] as Record<string, unknown>).hidden).toBe(true);
  });

  test("usage from turn_finished becomes one ledger row keyed by runId", async () => {
    const { runner } = makeRunner({
      processQueuedTurn: terminalTurn(listener, "end_turn", {
        prompt_tokens: 120,
        completion_tokens: 40,
        total_tokens: 160,
        step_count: 3,
        cached_input_tokens: 20,
        cache_write_tokens: 0,
        reasoning_tokens: 5,
      }),
    });

    await runner.run({
      task: task(),
      runId: "run-ledger",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    expect(records[0]?.runId).toBe("run-ledger");
    expect(records[0]?.source).toBe("cron");
    expect(records[0]?.outcome).toBe("completed");
    expect(records[0]?.sessionId).toBe("conv-1");
    expect(records[0]?.prompt).toBe(120);
    expect(records[0]?.steps).toBe(3);
  });

  test("a turn without usage still writes a row (accepted degradation)", async () => {
    const { runner } = makeRunner({
      processQueuedTurn: terminalTurn(listener),
    });
    await runner.run({
      task: task(),
      runId: "run-degraded",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });
    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    expect(records[0]?.runId).toBe("run-degraded");
    expect(records[0]?.prompt).toBe(0);
    expect(records[0]?.steps).toBe(0);
  });

  test("a failed turn is a failed run, and the run log says so (G-4)", async () => {
    const { runner } = makeRunner({
      processQueuedTurn: terminalTurn(listener, "llm_api_error"),
    });
    const result = await runner.run({
      task: task(),
      runId: "run-failed",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });
    expect(result.outcome).toBe("failed");

    const entries = readCronRunLogEntries(getCronRunLogPath("aaaa1111"), {
      jobId: "aaaa1111",
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.runId).toBe("run-failed");
    expect(entries[0]?.runOutcome).toBe("failed");
    expect(entries[0]?.outcome).toBe("failed");
    expect(entries[0]?.host).toBe("long-lived");
    expect(entries[0]?.status).toBe("error");
  });

  test("the permission state is restored after the run (Q-51)", async () => {
    const { runner } = makeRunner({
      processQueuedTurn: terminalTurn(listener),
    });
    const runtime =
      (
        listener as unknown as {
          permissionModeByConversation: Map<
            string,
            { mode: string; unattended?: boolean }
          >;
        }
      ).permissionModeByConversation ?? new Map();
    (
      listener as unknown as {
        permissionModeByConversation: Map<
          string,
          { mode: string; unattended?: boolean }
        >;
      }
    ).permissionModeByConversation = runtime;

    await runner.run({
      task: task({ permission: "standard" }),
      runId: "run-perm",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    for (const state of runtime.values()) {
      expect(state.unattended).toBeUndefined();
    }
  });

  test("an aborted run is cancelled and never enqueues", async () => {
    const { runner } = makeRunner();
    const controller = new AbortController();
    controller.abort();
    const result = await runner.run({
      task: task(),
      runId: "run-cancel",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: controller.signal,
    });
    expect(result.outcome).toBe("cancelled");
    expect(listener.streamObservers?.size ?? 0).toBe(0);
  });
});

describe("listener cron runner: command tasks", () => {
  test("compact dispatches to the shared F-04 body and records one row", async () => {
    const { runner } = makeRunner({
      commandContext: {
        resolveLocalBackend: () =>
          ({
            listTopics: () => ({ blocks: [] }),
            prepareCompaction: async () => {
              throw new Error("prepare refused by the stand-in backend");
            },
            applyCompaction: async () => {
              throw new Error("unreachable");
            },
          }) as never,
      },
    });

    const result = await runner.run({
      task: task({ type: "command", payload: "/compact" }),
      runId: "run-compact",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    expect(result.outcome).toBe("failed");
    expect(result.error).toContain("prepare refused");

    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    expect(records[0]?.source).toBe("cron");
    expect(records[0]?.runId).toBe("run-compact");

    const entries = readCronRunLogEntries(getCronRunLogPath("aaaa1111"), {
      jobId: "aaaa1111",
    });
    expect(entries[0]?.runOutcome).toBe("failed");
  });

  test("reflect launches the shared launcher with the scheduled trigger", async () => {
    const launches: Array<{ triggerSource?: string; permissionMode?: string }> =
      [];
    const { runner } = makeRunner({
      commandContext: {
        isMemfsEnabled: () => true,
        launchReflection: (async (options: {
          triggerSource?: string;
          permissionMode?: string;
        }) => {
          launches.push(options);
          return { launched: true, runId: "run-reflect" };
        }) as never,
      },
    });

    const result = await runner.run({
      task: task({
        type: "command",
        payload: "/reflect",
        permission: "standard",
      }),
      runId: "run-reflect",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    expect(result.outcome).toBe("success");
    expect(launches).toHaveLength(1);
    expect(launches[0]?.triggerSource).toBe("scheduled");
    // C-17: the child gets the task's tier, not `unrestricted`.
    expect(launches[0]?.permissionMode).toBe("standard");

    // The reflection child owns its spend, so the host writes no ledger row.
    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(0);

    const entries = readCronRunLogEntries(getCronRunLogPath("aaaa1111"), {
      jobId: "aaaa1111",
    });
    expect(entries[0]?.runOutcome).toBe("success");
    expect(entries[0]?.status).toBe("ok");
  });
});

describe("listener cron runner: host + pre-start failures", () => {
  test("the run log records the deps host (short-lived tick)", async () => {
    const { runner } = makeRunner({
      host: "short-lived",
      processQueuedTurn: terminalTurn(listener),
    });
    const result = await runner.run({
      task: task(),
      runId: "run-short",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });
    expect(result.outcome).toBe("success");

    const entries = readCronRunLogEntries(getCronRunLogPath("aaaa1111"), {
      jobId: "aaaa1111",
    });
    expect(entries.at(-1)?.host).toBe("short-lived");
  });

  test("no active listener runtime is a thrown F1 preflight failure", async () => {
    const { runner } = makeRunner({ activeRuntime: () => null });
    await expect(
      runner.run({
        task: task(),
        runId: "run-no-runtime",
        occurrence: "2026-10-28T03:00:00.000Z",
        signal: signal(),
      }),
    ).rejects.toMatchObject({ name: "ScheduledTaskPreflightError" });
  });

  test("a conversation that cannot be created is F1, not F2", async () => {
    const { runner } = makeRunner({
      createConversation: async () => {
        throw new Error("no model configured");
      },
    });
    const attempt = runner.run({
      task: task({ target: { kind: "new", hidden: false } }),
      runId: "run-create-fail",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });
    await expect(attempt).rejects.toMatchObject({
      name: "ScheduledTaskPreflightError",
    });
    await expect(attempt).rejects.toThrow("no model configured");
  });

  test("a missing target is F1, not a failed turn (F10)", async () => {
    const { runner } = makeRunner({
      resolveExistingTarget: async () => "missing",
    });
    await expect(
      runner.run({
        task: task(),
        runId: "run-missing-target",
        occurrence: "2026-10-28T03:00:00.000Z",
        signal: signal(),
      }),
    ).rejects.toThrow("does not exist");
    expect(listener.conversationRuntimes.size).toBe(0);
  });

  test("a hidden target is F1, not a failed turn (F10)", async () => {
    const { runner } = makeRunner({
      resolveExistingTarget: async () => "hidden",
    });
    await expect(
      runner.run({
        task: task(),
        runId: "run-hidden-target",
        occurrence: "2026-10-28T03:00:00.000Z",
        signal: signal(),
      }),
    ).rejects.toThrow("hidden");
  });

  test("a cancellation while creating the target never enqueues (F4)", async () => {
    const controller = new AbortController();
    const { runner } = makeRunner({
      createConversation: async () => {
        controller.abort();
        return { id: "conv-new" };
      },
    });
    const result = await runner.run({
      task: task({ target: { kind: "new", hidden: false } }),
      runId: "run-cancel-create",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: controller.signal,
    });
    expect(result.outcome).toBe("cancelled");
    // No queue item was left behind and no observer is waiting on a turn.
    for (const runtime of listener.conversationRuntimes.values()) {
      expect(runtime.queueRuntime?.length ?? 0).toBe(0);
    }
    expect(listener.streamObservers?.size ?? 0).toBe(0);
  });
});

// ── F4/F5/F9: cancellation, turn correlation, permission restore ────

/** The scoped runtime the runner will use for one target. */
function scopedRuntime(
  agentId = "agent-1",
  conversationId = "conv-1",
): ConversationRuntime {
  return ensureConversationQueueRuntime(
    listener,
    getOrCreateConversationRuntime(listener, agentId, conversationId),
  );
}

/**
 * A queued-turn processor whose turn hangs until its lease is aborted, i.e. the
 * turn the run started is still active when the run's timeout/cancel fires.
 */
function hangingTurn() {
  return async (queuedTurn: IncomingMessage, _batch: DequeuedBatch) => {
    const scoped = getOrCreateScopedRuntime(
      listener,
      queuedTurn.agentId,
      queuedTurn.conversationId,
    );
    const lease = scoped.turnLifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp",
    });
    await new Promise<void>((resolve) => {
      lease.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
}

/** Wait until `predicate` holds (microtask/timer flush). */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** A turn's ledger payload, with one drained stream's spend on its trajectory. */
function ledgerPayloadOf(conversationId: string): ListenerTurnLedgerPayload {
  const stats = new SessionStats();
  stats.accumulateTrajectory({
    apiDurationMs: 1_000,
    usageDelta: {
      promptTokens: 120,
      completionTokens: 40,
      totalTokens: 160,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      stepCount: 0,
    },
    usageSteps: 1,
  });
  return {
    agentId: "agent-1",
    conversationId,
    model: "m",
    stopReason: "end_turn",
    wallMs: 2_000,
    stats,
    usage: {
      prompt_tokens: 120,
      completion_tokens: 40,
      total_tokens: 160,
      step_count: 0,
    },
  };
}

describe("listener cron runner: cancelling and timing out a live turn (F4)", () => {
  test("a mid-turn timeout aborts the turn it started", async () => {
    const { runner } = makeRunner({
      processQueuedTurn: hangingTurn(),
    });
    const result = await runner.run({
      task: task({ timeoutMinutes: 0.001 }), // 60ms
      runId: "run-mid-timeout",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });
    expect(result.outcome).toBe("timeout");
    const conversation = scopedRuntime();
    expect(conversation.turnLifecycle.kind).toBe("cancelling");
    conversation.turnLifecycle.reset();
  });

  test("a mid-turn cancellation aborts the turn it started", async () => {
    const controller = new AbortController();
    const { runner } = makeRunner({ processQueuedTurn: hangingTurn() });
    const pending = runner.run({
      task: task({ timeoutMinutes: 0 }),
      runId: "run-mid-cancel",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: controller.signal,
    });
    const conversation = scopedRuntime();
    await waitFor(() => conversation.turnLifecycle.kind === "active");
    controller.abort();
    expect((await pending).outcome).toBe("cancelled");
    expect(conversation.turnLifecycle.kind).toBe("cancelling");
    conversation.turnLifecycle.reset();
  });

  test("cancelling before the turn starts removes the queue item", async () => {
    const controller = new AbortController();
    const terminal = terminalTurn(listener);
    let releaseValidation: () => void = () => {};
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = () => resolve();
    });
    const { runner } = makeRunner({
      resolveExistingTarget: async () => {
        await validationGate;
        return "ok" as const;
      },
      processQueuedTurn: terminal,
    });
    const pending = runner.run({
      task: task({ timeoutMinutes: 0 }),
      runId: "run-cancel-queued",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: controller.signal,
    });
    // Take the conversation with a foreign turn so the pump cannot consume the
    // scheduled item; the run's item then waits in the queue.
    const conversation = scopedRuntime();
    const foreignLease = conversation.turnLifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp",
    });
    releaseValidation();
    await waitFor(() => conversation.queueRuntime.length === 1);
    controller.abort();
    expect((await pending).outcome).toBe("cancelled");
    // The item was dropped and the foreign turn was left alone.
    expect(conversation.queueRuntime.length).toBe(0);
    expect(conversation.turnLifecycle.isCurrent(foreignLease)).toBe(true);
    conversation.turnLifecycle.reset();
  });

  test("an authoritative queue clear settles the run as cancelled (F4)", async () => {
    const terminal = terminalTurn(listener);
    let releaseValidation: () => void = () => {};
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = () => resolve();
    });
    const { runner } = makeRunner({
      resolveExistingTarget: async () => {
        await validationGate;
        return "ok" as const;
      },
      processQueuedTurn: terminal,
    });
    const pending = runner.run({
      task: task({ timeoutMinutes: 0 }),
      runId: "run-queue-cleared",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });
    const conversation = scopedRuntime();
    const foreignLease = conversation.turnLifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp",
    });
    releaseValidation();
    await waitFor(() => conversation.queueRuntime.length === 1);

    // A reset/clear elsewhere drops the item; the run must learn it will never
    // run instead of waiting for its timeout. The queue transition names a cron
    // item by its own id (`cm-<id>`), which is what the observer matches on.
    const item = conversation.queueRuntime.peekReady()[0];
    expect(item).toBeDefined();
    conversation.queueRuntime.clear("cancelled");
    notifyStreamObservers(
      listener,
      {
        type: "update_queue",
        queue: [],
        removed: [
          {
            client_message_id: `cm-${item?.id}`,
            disposition: "cancelled",
          },
        ],
      },
      { agent_id: "agent-1", conversation_id: "conv-1" },
    );
    const result = await pending;
    expect(result.outcome).toBe("cancelled");
    // The foreign turn is untouched: a cleared item is not a turn to interrupt.
    expect(conversation.turnLifecycle.isCurrent(foreignLease)).toBe(true);
    conversation.turnLifecycle.reset();
  });
});

describe("listener cron runner: terminal correlation (F5)", () => {
  test("a foreign turn's terminal does not settle a run whose item is queued", async () => {
    const controller = new AbortController();
    const terminal = terminalTurn(listener);
    let releaseValidation: () => void = () => {};
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = () => resolve();
    });
    const { runner } = makeRunner({
      resolveExistingTarget: async () => {
        await validationGate;
        return "ok" as const;
      },
      processQueuedTurn: terminal,
    });
    const pending = runner.run({
      task: task({ timeoutMinutes: 0 }),
      runId: "run-foreign",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: controller.signal,
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    const conversation = scopedRuntime();
    const foreignLease = conversation.turnLifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp",
    });
    releaseValidation();
    await waitFor(() => conversation.queueRuntime.length === 1);

    // A user turn on this conversation finished; the run's own item is still
    // queued, so it must not settle the run (and must not bill it as failed).
    notifyStreamObservers(
      listener,
      {
        type: "turn_finished",
        turn_id: "turn-user",
        stop_reason: "llm_api_error",
      },
      { agent_id: "agent-1", conversation_id: "conv-1" },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(conversation.queueRuntime.length).toBe(1);

    // Let the pump run this run's item; its own terminal settles it.
    conversation.turnLifecycle.finish(foreignLease, "end_turn");
    scheduleQueuePump(conversation, transport, opts, terminal);
    const result = await pending;
    expect(result.outcome).toBe("success");
  });
});

describe("listener cron runner: permission state (F9)", () => {
  test("a user mode change during the run survives the restore", async () => {
    let turnState: { mode?: string; unattended?: boolean } | undefined;
    const { runner } = makeRunner({
      processQueuedTurn: async (queuedTurn, batch) => {
        // The turn runs at the task's tier through a detached state (Q-51), not
        // by owning the conversation's preference.
        bindScheduledTurnPermission(listener, batch);
        turnState = takeScheduledTurnPermissionState(listener, batch.batchId);
        // Simulate the user switching mode while the scheduled turn runs.
        const state = getOrCreateConversationPermissionModeStateRef(
          listener,
          "agent-1",
          queuedTurn.conversationId ?? "conv-1",
        );
        state.mode = "standard";
        await terminalTurn(listener)(queuedTurn, batch);
      },
    });
    await runner.run({
      task: task({ permission: "unrestricted" }),
      runId: "run-user-mode",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });
    const state = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );
    expect(turnState).toEqual({ mode: "unrestricted", unattended: true });
    // The user's newer choice wins; the run's tier is not restored over it.
    expect(state.mode).toBe("standard");
    // The run never owned the stored state, so there is nothing to restore and
    // no leftover `unattended` on the user's preference.
    expect(state.unattended).toBeUndefined();
  });
});

describe("listener cron runner: scheduled-run context (usage ledger)", () => {
  // A leaked context would silence the next interactive turn's ledger row for
  // this conversation, so no test may leave one behind.
  afterEach(() => {
    __testResetScheduledRunContext();
  });

  test("the run's context is set for the turn and cleared when it ends", async () => {
    const during: Array<string | null> = [];
    const { runner } = makeRunner({
      processQueuedTurn: async (queuedTurn, batch) => {
        // This is the moment the real turn's terminal writer peeks (B-01a).
        during.push(
          peekScheduledRunContext(queuedTurn.conversationId)?.runId ?? null,
        );
        await terminalTurn(listener)(queuedTurn, batch);
      },
    });

    const result = await runner.run({
      task: task(),
      runId: "run-ctx",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    expect(result.outcome).toBe("success");
    expect(during).toEqual(["run-ctx"]);
    expect(peekScheduledRunContext("conv-1")).toBeNull();
  });

  test("a queue-full early return still clears the context", async () => {
    let releaseValidation: () => void = () => {};
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = () => resolve();
    });
    const { runner } = makeRunner({
      resolveExistingTarget: async () => {
        await validationGate;
        return "ok" as const;
      },
    });
    const pending = runner.run({
      task: task(),
      runId: "run-full",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    // Fill the conversation queue to its hard ceiling while the run is inside
    // `runPrompt` (past the busy wait), so the run's own enqueue is rejected.
    // Non-coalescable items: a coalescable one would be dropped at the soft
    // limit instead of growing the queue to the ceiling.
    const conversation = scopedRuntime();
    let filled = 0;
    while (
      conversation.queueRuntime.enqueue({
        kind: "approval_result",
        source: "system",
        text: `fill-${filled}`,
      } as Omit<ApprovalResultQueueItem, "id" | "enqueuedAt">) !== null
    ) {
      filled += 1;
    }
    expect(filled).toBeGreaterThan(0);
    expect(conversation.queueRuntime.length).toBe(filled);
    releaseValidation();

    const result = await pending;
    expect(result.outcome).toBe("failed");
    expect(result.error).toBe("the conversation queue is full");
    // The early return goes through the same finally: no stale context, or this
    // conversation's later user turns would never be billed again.
    expect(peekScheduledRunContext("conv-1")).toBeNull();
    // Nothing was billed: no turn ran, and the host's row only exists for a run.
    expect(await readUsageLedger({ prune: false })).toHaveLength(0);
  });

  test("the turn writer yields, so the run bills exactly one row", async () => {
    const seen: { writerReturned: boolean | null } = { writerReturned: null };
    const { runner } = makeRunner({
      processQueuedTurn: async (queuedTurn, batch) => {
        // What turn.ts's terminal does: the listener writer peeks the scheduled
        // context before appending, and yields when a run owns the turn.
        seen.writerReturned = await recordListenerTurnUsage(
          ledgerPayloadOf(queuedTurn.conversationId ?? "conv-1"),
        );
        await terminalTurn(listener)(queuedTurn, batch);
      },
    });

    await runner.run({
      task: task(),
      runId: "run-once",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    // Without the context this writer appends an `interactive` row with the same
    // tokens — the double write this test exists to keep out.
    expect(seen.writerReturned).toBe(false);
    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    expect(records[0]?.source).toBe("cron");
    expect(records[0]?.runId).toBe("run-once");
    expect(records[0]?.sessionId).toBe("conv-1");
  });
});
