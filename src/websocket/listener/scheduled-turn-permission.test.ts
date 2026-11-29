/**
 * The scheduled-run permission registry: the tier a run executes with is
 * registered per run, handed to exactly one turn, and never written to the
 * conversation's preference map.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { DequeuedBatch, QueueItem } from "@/queue/queue-runtime";
import { createRuntime } from "@/websocket/listener/lifecycle";
import {
  getConversationPermissionModeState,
  getOrCreateConversationPermissionModeStateRef,
  getPermissionModeScopeKey,
} from "@/websocket/listener/permission-mode";
import {
  __testResetScheduledTurnPermissions,
  activateTurnPermissionState,
  bindScheduledTurnPermission,
  clearScheduledRunPermission,
  getTurnPermissionState,
  installScheduledRunPermission,
  isModeLocked,
  registerScheduledRunPermission,
  releaseScheduledTurnPermission,
  releaseTurnPermissionState,
  takeScheduledTurnPermissionState,
  withScheduledTurnPermission,
} from "@/websocket/listener/scheduled-turn-permission";
import type { ListenerRuntime } from "@/websocket/listener/types";

let listener: ListenerRuntime;

function cronBatch(batchId: string, runId?: string): DequeuedBatch {
  const item: QueueItem = {
    id: `${batchId}-item`,
    enqueuedAt: 0,
    kind: "cron_prompt",
    source: "cron",
    text: "hello",
    cronTaskId: "task-1",
    agentId: "agent-1",
    conversationId: "conv-1",
    ...(runId ? { runId } : {}),
  };
  return { batchId, items: [item], mergedCount: 1, queueLenAfter: 0 };
}

function userBatch(batchId: string): DequeuedBatch {
  const item: QueueItem = {
    id: `${batchId}-item`,
    enqueuedAt: 0,
    kind: "message",
    source: "user",
    content: "hi",
    agentId: "agent-1",
    conversationId: "conv-1",
  };
  return { batchId, items: [item], mergedCount: 1, queueLenAfter: 0 };
}

beforeEach(() => {
  __testResetScheduledTurnPermissions();
  listener = createRuntime();
});

describe("scheduled run permission registry", () => {
  test("a registered run locks exactly its own conversation", () => {
    registerScheduledRunPermission(listener, {
      runId: "run-1",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "standard",
    });

    expect(isModeLocked(listener, "agent-1", "conv-1")).toBe(true);
    expect(isModeLocked(listener, "agent-1", "conv-2")).toBe(false);
    // A non-default conversation is keyed by its own id, exactly like the
    // preference map (`getPermissionModeScopeKey`); the agent only narrows the
    // implicit "default" conversation.
    expect(isModeLocked(listener, "agent-2", "conv-1")).toBe(true);
    // The implicit conversation is keyed per agent, like the preference map.
    registerScheduledRunPermission(listener, {
      runId: "run-default",
      agentId: "agent-1",
      conversationId: "default",
      mode: "standard",
    });
    expect(isModeLocked(listener, "agent-1", "default")).toBe(true);
    expect(isModeLocked(listener, "agent-2", "default")).toBe(false);

    expect(clearScheduledRunPermission(listener, "run-1")).toBe(true);
    expect(isModeLocked(listener, "agent-1", "conv-1")).toBe(false);
    expect(clearScheduledRunPermission(listener, "run-1")).toBe(false);
  });

  test("the bound batch gets a detached state and never the conversation's", () => {
    // Other files in the worker share the session mode and its settings cache,
    // so assert the invariants instead of absolute values: the run must add no
    // entry, and must never stamp its own tier or the unattended flag on the
    // conversation's stored state.
    const before = listener.permissionModeByConversation.size;
    registerScheduledRunPermission(listener, {
      runId: "run-2",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "acceptEdits",
    });

    expect(
      bindScheduledTurnPermission(listener, cronBatch("batch-1", "run-2")),
    ).toBe(true);
    const state = takeScheduledTurnPermissionState(listener, "batch-1");
    expect(state).toEqual({ mode: "acceptEdits", unattended: true });

    // One-shot: the next turn on that batch id cannot inherit the tier.
    expect(
      takeScheduledTurnPermissionState(listener, "batch-1"),
    ).toBeUndefined();

    // Nothing reached the conversation preference: no new entry, and no stored
    // tier replaced by the run's.
    expect(listener.permissionModeByConversation.size).toBe(before);
    const stored = listener.permissionModeByConversation.get(
      getPermissionModeScopeKey("agent-1", "conv-1"),
    );
    expect(stored?.mode ?? null).not.toBe("acceptEdits");
    expect(stored?.unattended ?? false).toBe(false);
    expect(
      getConversationPermissionModeState(listener, "agent-1", "conv-1").mode,
    ).not.toBe("acceptEdits");
  });

  test("a user batch binds nothing and falls back to the preference", () => {
    registerScheduledRunPermission(listener, {
      runId: "run-3",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "strict",
    });

    expect(bindScheduledTurnPermission(listener, userBatch("batch-user"))).toBe(
      false,
    );
    expect(
      takeScheduledTurnPermissionState(listener, "batch-user"),
    ).toBeUndefined();
  });

  test("a scheduled batch whose run is gone fails closed, never to the user's tier", () => {
    // The run cleared in `finally` after its item was already consumed but
    // before the turn began: the item still exists and must not inherit the
    // user's (wider) preference or become interactive.
    registerScheduledRunPermission(listener, {
      runId: "run-late",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "unrestricted",
    });
    clearScheduledRunPermission(listener, "run-late");

    expect(
      bindScheduledTurnPermission(
        listener,
        cronBatch("batch-late", "run-late"),
      ),
    ).toBe(true);
    expect(takeScheduledTurnPermissionState(listener, "batch-late")).toEqual({
      mode: "standard",
      unattended: true,
    });

    // A pre-F-05 cron item carries no run id and is fail-closed the same way.
    expect(
      bindScheduledTurnPermission(listener, cronBatch("batch-legacy")),
    ).toBe(true);
    expect(takeScheduledTurnPermissionState(listener, "batch-legacy")).toEqual({
      mode: "standard",
      unattended: true,
    });
  });

  test("a coalesced batch takes the narrowest tier of its runs", () => {
    for (const [runId, mode] of [
      ["run-wide", "unrestricted"],
      ["run-narrow", "standard"],
    ] as const) {
      registerScheduledRunPermission(listener, {
        runId,
        agentId: "agent-1",
        conversationId: "conv-1",
        mode,
      });
    }
    const batch: DequeuedBatch = {
      batchId: "batch-coalesced",
      mergedCount: 2,
      queueLenAfter: 0,
      items: [
        ...cronBatch("x", "run-wide").items,
        ...cronBatch("y", "run-narrow").items,
      ],
    };

    expect(bindScheduledTurnPermission(listener, batch)).toBe(true);
    expect(
      takeScheduledTurnPermissionState(listener, "batch-coalesced"),
    ).toEqual({ mode: "standard", unattended: true });
  });

  test("an orphan next to a live run floors the batch at the fail-closed tier", () => {
    registerScheduledRunPermission(listener, {
      runId: "run-live-wide",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "unrestricted",
    });
    // A coalesced batch: one item still has its run, one was cancelled after the
    // batch was consumed. The unknown item must not ride the live run's tier.
    const batch: DequeuedBatch = {
      batchId: "batch-mixed",
      mergedCount: 2,
      queueLenAfter: 0,
      items: [
        ...cronBatch("x", "run-live-wide").items,
        ...cronBatch("y", "run-cancelled-elsewhere").items,
      ],
    };

    expect(bindScheduledTurnPermission(listener, batch)).toBe(true);
    expect(takeScheduledTurnPermissionState(listener, "batch-mixed")).toEqual({
      mode: "standard",
      unattended: true,
    });
  });

  test("the dispatch wrapper always releases the binding", async () => {
    registerScheduledRunPermission(listener, {
      runId: "run-wrap",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "acceptEdits",
    });
    const batch = cronBatch("batch-wrap", "run-wrap");
    const seen: Array<string | undefined> = [];

    await withScheduledTurnPermission(listener, batch, async () => {
      seen.push(takeScheduledTurnPermissionState(listener, "batch-wrap")?.mode);
    });

    expect(seen).toEqual(["acceptEdits"]);
    expect(
      takeScheduledTurnPermissionState(listener, "batch-wrap"),
    ).toBeUndefined();
  });

  test("the wrapper releases even when the dispatch throws", async () => {
    registerScheduledRunPermission(listener, {
      runId: "run-throw",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "acceptEdits",
    });
    const batch = cronBatch("batch-throw", "run-throw");

    await expect(
      withScheduledTurnPermission(listener, batch, async () => {
        throw new Error("dispatch failed");
      }),
    ).rejects.toThrow("dispatch failed");

    expect(
      takeScheduledTurnPermissionState(listener, "batch-throw"),
    ).toBeUndefined();
  });

  test("a failing lock push leaves no lock behind", () => {
    const run = {
      runId: "run-push-throws",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "standard" as const,
    };
    expect(() =>
      installScheduledRunPermission(listener, run, () => {
        throw new Error("status push failed");
      }),
    ).toThrow("status push failed");
    expect(isModeLocked(listener, "agent-1", "conv-1")).toBe(false);
    expect(
      takeScheduledTurnPermissionState(listener, "batch-nothing"),
    ).toBeUndefined();
  });

  test("release clears the lock even when the unlock push fails", () => {
    let failing = false;
    const release = installScheduledRunPermission(
      listener,
      {
        runId: "run-release-throws",
        agentId: "agent-1",
        conversationId: "conv-1",
        mode: "standard",
      },
      () => {
        if (failing) throw new Error("unlock push failed");
      },
    );
    expect(isModeLocked(listener, "agent-1", "conv-1")).toBe(true);

    failing = true;
    expect(() => release()).not.toThrow();
    expect(isModeLocked(listener, "agent-1", "conv-1")).toBe(false);
  });

  test("taking a batch activates its state for in-turn consumers", () => {
    registerScheduledRunPermission(listener, {
      runId: "run-activate",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "standard",
    });
    bindScheduledTurnPermission(
      listener,
      cronBatch("batch-activate", "run-activate"),
    );

    const taken = takeScheduledTurnPermissionState(listener, "batch-activate");
    if (!taken) throw new Error("batch-activate was not bound");
    // What the turn's own send and recovery paths read is the object the turn
    // took, so a recovered approval cannot be classified at the user's tier.
    expect(getTurnPermissionState(listener, "agent-1", "conv-1")).toBe(taken);

    releaseTurnPermissionState(listener, "agent-1", "conv-1");
    expect(getTurnPermissionState(listener, "agent-1", "conv-1")).toEqual({
      mode: getConversationPermissionModeState(listener, "agent-1", "conv-1")
        .mode,
    });
  });

  test("an active turn hands its detached state to in-turn consumers", () => {
    const shared = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );
    // No turn running: the read is the conversation preference, by identity, so
    // live mode changes keep propagating.
    expect(getTurnPermissionState(listener, "agent-1", "conv-1")).toBe(shared);

    const detached = {
      mode: "standard" as const,
      unattended: true as const,
    };
    activateTurnPermissionState(listener, "agent-1", "conv-1", detached);
    expect(getTurnPermissionState(listener, "agent-1", "conv-1")).toBe(
      detached,
    );

    releaseTurnPermissionState(listener, "agent-1", "conv-1");
    expect(getTurnPermissionState(listener, "agent-1", "conv-1")).toBe(shared);
  });

  test("a dispatch that throws after the take still releases the active state", async () => {
    registerScheduledRunPermission(listener, {
      runId: "run-begin-throws",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "standard",
    });
    const batch = cronBatch("batch-begin-throws", "run-begin-throws");
    const shared = getOrCreateConversationPermissionModeStateRef(
      listener,
      "agent-1",
      "conv-1",
    );

    await expect(
      withScheduledTurnPermission(listener, batch, async () => {
        // The window that used to leak: the batch is taken (which activates the
        // state) and then the turn's lifecycle begin refuses, so the turn's own
        // try/finally never runs.
        expect(
          takeScheduledTurnPermissionState(listener, "batch-begin-throws"),
        ).toBeDefined();
        throw new Error("lifecycle begin refused");
      }),
    ).rejects.toThrow("lifecycle begin refused");

    // The next turn of this conversation must read the user's preference again,
    // not the task tier and not `unattended`.
    expect(getTurnPermissionState(listener, "agent-1", "conv-1")).toBe(shared);
    expect(shared.unattended).toBeUndefined();
  });

  test("a release for one batch cannot clear another turn's state", async () => {
    registerScheduledRunPermission(listener, {
      runId: "run-old",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "standard",
    });
    const oldBatch = cronBatch("batch-old", "run-old");
    await withScheduledTurnPermission(listener, oldBatch, async () => {
      takeScheduledTurnPermissionState(listener, "batch-old");
    });

    // A newer turn owns the conversation now.
    const newer = { mode: "acceptEdits" as const, unattended: false as const };
    activateTurnPermissionState(listener, "agent-1", "conv-1", newer);
    // A late dispatch release for the finished batch must not touch it.
    releaseScheduledTurnPermission(listener, "batch-old");
    expect(getTurnPermissionState(listener, "agent-1", "conv-1")).toBe(newer);
  });

  test("the test reset drops every registration and binding", () => {
    registerScheduledRunPermission(listener, {
      runId: "run-reset",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "standard",
    });
    bindScheduledTurnPermission(
      listener,
      cronBatch("batch-reset", "run-reset"),
    );

    __testResetScheduledTurnPermissions();

    expect(isModeLocked(listener, "agent-1", "conv-1")).toBe(false);
    expect(
      takeScheduledTurnPermissionState(listener, "batch-reset"),
    ).toBeUndefined();
  });

  test("a lock on one listener does not leak to another runtime", () => {
    const other = createRuntime();
    registerScheduledRunPermission(listener, {
      runId: "run-4",
      agentId: "agent-1",
      conversationId: "conv-1",
      mode: "standard",
    });

    expect(isModeLocked(listener, "agent-1", "conv-1")).toBe(true);
    expect(isModeLocked(other, "agent-1", "conv-1")).toBe(false);
  });
});
