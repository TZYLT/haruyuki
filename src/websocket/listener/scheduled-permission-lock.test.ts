/**
 * Scheduled runs must not touch the conversation's permission *preference*.
 *
 * The producer this pins: `createListenerCronRunner` runs one prompt with the
 * task's tier, and the turn that runs it finalizes through
 * `runListenerTurnCleanup` (prune + persist) *before* the runner's own
 * restore in `finally`. Installing the task tier by mutating the shared
 * per-conversation state — what the base does — therefore lets the cleanup
 * delete or persist the task tier as if the user had chosen it.
 *
 * Every assertion here is about observable state (the conversation preference
 * and `remote-settings.json`), so the test fails on the base and passes because
 * the producer changed, not because a consumer tolerates bad state.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import type { ScheduleTaskV2 } from "@/cron/cron-types";
import type { DequeuedBatch } from "@/queue/queue-runtime";
import { __testResetScheduledRunContext } from "@/usage/scheduled-run-context";
import { handleChangeDeviceStateInput } from "@/websocket/listener/control-inputs";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { createListenerCronRunner } from "@/websocket/listener/cron-host";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import { createRuntime } from "@/websocket/listener/lifecycle";
import {
  getConversationPermissionModeState,
  getOrCreateConversationPermissionModeStateRef,
  getPermissionModeScopeKey,
  persistPermissionModeMapForRuntime,
} from "@/websocket/listener/permission-mode";
import { buildDeviceStatus } from "@/websocket/listener/protocol-outbound";
import {
  loadRemoteSettings,
  resetRemoteSettingsCache,
} from "@/websocket/listener/remote-settings";
import { setActiveRuntime } from "@/websocket/listener/runtime";
import {
  __testResetScheduledTurnPermissions,
  registerScheduledRunPermission,
  takeScheduledTurnPermissionState,
  withScheduledTurnPermission,
} from "@/websocket/listener/scheduled-turn-permission";
import { notifyStreamObservers } from "@/websocket/listener/stream-observers";
import type { LocalTransport } from "@/websocket/listener/transport";
import { runListenerTurnCleanup } from "@/websocket/listener/turn-cleanup";
import type {
  IncomingMessage,
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "@/websocket/listener/types";

/** A local transport that keeps every frame, so status pushes are assertable. */
class RecordingTransport implements LocalTransport {
  readonly kind = "local" as const;
  readonly bufferedAmount = 0;
  readonly sent: string[] = [];

  isOpen(): boolean {
    return true;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  frames(type: string): Array<Record<string, unknown>> {
    return this.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((frame) => frame.type === type);
  }
}

const opts: StartListenerOptions = {
  connectionId: "conn-test",
  wsUrl: "wss://example.test/ws",
  deviceId: "device-test",
  connectionName: "scheduled-permission-test",
  onConnected: () => {},
  onDisconnected: () => {},
  onError: () => {},
};

const originalHome = process.env.HOME,
  originalDisableScheduler = process.env.HARUYUKI_DISABLE_CRON_SCHEDULER;
let tempHome: string | null = null;
let listener: ListenerRuntime;
let transport: RecordingTransport;

function task(overrides: Partial<ScheduleTaskV2> = {}): ScheduleTaskV2 {
  return {
    id: "perm-task",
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

function terminalTurn(): ProcessQueuedTurn {
  return async (queuedTurn: IncomingMessage) => {
    notifyStreamObservers(
      listener,
      { type: "turn_finished", turn_id: "turn-1", stop_reason: "end_turn" },
      {
        agent_id: queuedTurn.agentId,
        conversation_id: queuedTurn.conversationId,
      },
    );
  };
}

/**
 * The production order inside one turn: the terminal event settles the run's
 * observer, then the turn's own cleanup runs *in the same synchronous stack*,
 * and only afterwards does the runner's `finally` restore.
 *
 * `runListenerTurnCleanup` with `agentId: null` does its prune + persist before
 * its first `await`, exactly as it does for a prompt turn with no channel
 * runtime tools, so this stub keeps the stack shape the real turn has.
 */
function turnWithRealCleanup(): ProcessQueuedTurn {
  const terminal = terminalTurn();
  return async (queuedTurn: IncomingMessage, batch: DequeuedBatch) => {
    const scoped = getOrCreateScopedRuntime(
      listener,
      queuedTurn.agentId,
      queuedTurn.conversationId,
    );
    const cleanup = runListenerTurnCleanup({
      runtime: scoped,
      agentId: null,
      normalizedAgentId: null,
      conversationId: queuedTurn.conversationId ?? "conv-1",
      finalized: true,
    });
    await terminal(queuedTurn, batch);
    await cleanup;
  };
}

function makeRunner(processQueuedTurn: ProcessQueuedTurn) {
  return createListenerCronRunner({
    transport,
    opts,
    processQueuedTurn,
    activeRuntime: () => listener,
    createConversation: async () => ({ id: "conv-new" }),
    resolveExistingTarget: async () => "ok" as const,
    recoverStaleRuns: async () => ({ recovered: 0 }),
    now: () => Date.parse("2026-10-28T03:00:00.000Z"),
    pollIntervalMs: 5,
  });
}

const signal = () => new AbortController().signal;

beforeEach(async () => {
  process.env.HARUYUKI_DISABLE_CRON_SCHEDULER = "1";
  tempHome = await mkdtemp(join(os.tmpdir(), "letta-sched-perm-"));
  process.env.HOME = tempHome;
  resetRemoteSettingsCache();
  listener = createRuntime();
  setActiveRuntime(listener);
  transport = new RecordingTransport();
});

afterEach(async () => {
  __testResetScheduledRunContext();
  __testResetScheduledTurnPermissions();
  resetRemoteSettingsCache();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalDisableScheduler === undefined) {
    delete process.env.HARUYUKI_DISABLE_CRON_SCHEDULER;
  } else {
    process.env.HARUYUKI_DISABLE_CRON_SCHEDULER = originalDisableScheduler;
  }
  if (tempHome) {
    // Windows can hold the directory briefly (the scoped runtime keeps its
    // working directory); a retry keeps the cleanup from failing the test.
    await rm(tempHome, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    }).catch(() => {});
    tempHome = null;
  }
});

describe("a scheduled prompt run does not own the conversation preference", () => {
  test("a task tier equal to the session default cannot delete the user's tier", async () => {
    const userState = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );
    userState.mode = "strict";
    persistPermissionModeMapForRuntime(listener);
    const key = getPermissionModeScopeKey("agent-1", "conv-1");
    expect(loadRemoteSettings().permissionModeMap?.[key]?.mode).toBe("strict");

    await makeRunner(turnWithRealCleanup()).run({
      task: task({ permission: "unrestricted" }),
      runId: "run-same-default",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    // The run installed "unrestricted", which equals the session default, so the
    // base's cleanup prunes the entry and the restore lands on a detached object.
    expect(
      getConversationPermissionModeState(listener, "agent-1", "conv-1").mode,
    ).toBe("strict");
    expect(loadRemoteSettings().permissionModeMap?.[key]?.mode).toBe("strict");
  });

  test("a task tier that differs from the session default cannot reach the disk", async () => {
    const userState = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );
    userState.mode = "strict";
    persistPermissionModeMapForRuntime(listener);
    const key = getPermissionModeScopeKey("agent-1", "conv-1");

    await makeRunner(turnWithRealCleanup()).run({
      task: task({ permission: "standard" }),
      runId: "run-other-tier",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    expect(loadRemoteSettings().permissionModeMap?.[key]?.mode).toBe("strict");
    expect(
      getConversationPermissionModeState(listener, "agent-1", "conv-1").mode,
    ).toBe("strict");
  });

  test("the run leaves no conversation entry behind that the user did not set", async () => {
    await makeRunner(turnWithRealCleanup()).run({
      task: task({ permission: "standard" }),
      runId: "run-no-preference",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    expect(listener.permissionModeByConversation.size).toBe(0);
    expect(loadRemoteSettings().permissionModeMap ?? {}).toEqual({});
  });
});

describe("the run locks tier writes instead of rewriting the preference", () => {
  test("scoped status reports the lock and keeps the user's tier", async () => {
    const userState = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );
    userState.mode = "strict";
    const during: Array<{ locked?: boolean; mode?: string }> = [];

    await makeRunner(async (queuedTurn, batch) => {
      const status = buildDeviceStatus(listener, {
        agent_id: "agent-1",
        conversation_id: "conv-1",
      });
      during.push({
        locked: status.permission_mode_locked,
        mode: status.current_permission_mode,
      });
      await terminalTurn()(queuedTurn, batch);
    }).run({
      task: task({ permission: "unrestricted" }),
      runId: "run-locked",
      occurrence: "2026-10-28T03:00:00.000Z",
      signal: signal(),
    });

    // The lock is live while the run owns the conversation, and the tier the
    // status reports is still the user's, never the task's.
    expect(during).toEqual([{ locked: true, mode: "strict" }]);
    const after = buildDeviceStatus(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-1",
    });
    expect(after.permission_mode_locked).toBe(false);
    expect(after.current_permission_mode).toBe("strict");
  });

  test("only scoped status reports the lock; unscoped status omits it", () => {
    registerScheduledRunPermission(listener, {
      runId: "run-status",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "standard",
    });

    const scoped = buildDeviceStatus(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-1",
    });
    expect(scoped.permission_mode_locked).toBe(true);

    // No conversation in the request: a lock is a fact about one conversation,
    // so the field is absent rather than a misleading false.
    expect(buildDeviceStatus(listener)).not.toHaveProperty(
      "permission_mode_locked",
    );
    // Agent-only is not fully scoped either: without a conversation the answer
    // would be about the wrong thing.
    expect(
      buildDeviceStatus(listener, { agent_id: "agent-1" }),
    ).not.toHaveProperty("permission_mode_locked");
  });

  test("change_device_state refuses the tier while locked and still moves the cwd", async () => {
    registerScheduledRunPermission(listener, {
      runId: "run-guard",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "unrestricted",
    });
    const userState = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );
    userState.mode = "strict";
    const target = await mkdtemp(join(os.tmpdir(), "letta-sched-perm-cwd-"));

    const recorder = new RecordingTransport();
    let pumped = 0;
    await handleChangeDeviceStateInput(
      listener,
      {
        command: {
          type: "change_device_state",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: { mode: "acceptEdits", cwd: target },
        },
        socket: recorder as unknown as WebSocket,
        opts: {},
        processQueuedTurn: async () => {},
      },
      {
        scheduleQueuePump: () => {
          pumped += 1;
        },
      },
    );

    // The tier change was refused, with a stable marker on the wire.
    expect(
      getConversationPermissionModeState(listener, "agent-1", "conv-1").mode,
    ).toBe("strict");
    expect(recorder.sent.join("\n")).toContain(
      '"error_code":"permission_mode_locked"',
    );
    // ... and the cwd part of the same command still applied.
    expect(getConversationWorkingDirectory(listener, "agent-1", "conv-1")).toBe(
      await realpath(target),
    );
    expect(pumped).toBeGreaterThan(0);
    await rm(target, { recursive: true, force: true, maxRetries: 5 });
  });

  test("a scheduled item whose run was cancelled before the turn runs fail-closes", async () => {
    // The queue item was consumed into a batch, then the run was cancelled
    // before the turn began: the item still runs, and must not inherit the
    // user's tier or become interactive.
    const userState = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );
    userState.mode = "unrestricted";
    registerScheduledRunPermission(listener, {
      runId: "run-cancelled",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "unrestricted",
    });
    // cron-host's `finally` clears the run as part of the cancellation.
    __testResetScheduledTurnPermissions();
    registerScheduledRunPermission(listener, {
      runId: "other-run",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "unrestricted",
    });
    __testResetScheduledTurnPermissions();
    registerScheduledRunPermission(listener, {
      runId: "unrelated",
      agentId: "agent-1",
      conversationId: "other-conversation",
      mode: "unrestricted",
    });

    const batch: DequeuedBatch = {
      batchId: "batch-cancelled",
      mergedCount: 1,
      queueLenAfter: 0,
      items: [
        {
          id: "cancelled-item",
          enqueuedAt: 0,
          kind: "cron_prompt",
          source: "cron",
          text: "hello",
          cronTaskId: "perm-task",
          agentId: "agent-1",
          conversationId: "conv-1",
          runId: "run-cancelled",
        },
      ],
    };
    let state: { mode?: string; unattended?: boolean } | undefined;
    await withScheduledTurnPermission(listener, batch, async () => {
      state = takeScheduledTurnPermissionState(listener, "batch-cancelled");
    });

    expect(state).toEqual({ mode: "standard", unattended: true });
    expect(
      getConversationPermissionModeState(listener, "agent-1", "conv-1").mode,
    ).toBe("unrestricted");
  });

  test("after the run is gone a normal tier change applies again", async () => {
    const userState = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );
    userState.mode = "strict";
    registerScheduledRunPermission(listener, {
      runId: "run-released",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "unrestricted",
    });
    __testResetScheduledTurnPermissions();

    const recorder = new RecordingTransport();
    await handleChangeDeviceStateInput(
      listener,
      {
        command: {
          type: "change_device_state",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: { mode: "acceptEdits" },
        },
        socket: recorder as unknown as WebSocket,
        opts: {},
        processQueuedTurn: async () => {},
      },
      { scheduleQueuePump: () => {} },
    );

    expect(
      getConversationPermissionModeState(listener, "agent-1", "conv-1").mode,
    ).toBe("acceptEdits");
    expect(recorder.sent.join("\n")).not.toContain("permission_mode_locked");
  });
});
