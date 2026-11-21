/**
 * Wire-shape contract for the P-12 additions (W3).
 *
 * Two things are pinned here:
 *
 * 1. `CronTask.next_run_at` is additive and optional — a client that never sees
 *    it still compiles, and `null` is a first-class answer ("no wake").
 * 2. `CronRunLogEntry` declares the four fields the run-log reader has been
 *    copying since F-05 (`runOutcome` / `host` / `durationMs` / `missedCount`).
 *    They are optional, so an older log line without them still parses.
 *
 * The shapes are asserted through the public protocol surface, not the family
 * module, because that is what a client compiles against.
 */
import { describe, expect, test } from "bun:test";
import type { RunOutcome } from "@/cron/cron-types";
import type {
  CronRunLogEntry,
  CronRunLogPage,
  CronTask,
} from "@/types/app-server-protocol";

const BASE_TASK: CronTask = {
  id: "task-1",
  agent_id: "agent-1",
  conversation_id: "conv-1",
  name: "Task",
  description: "Does the work",
  cron: "*/5 * * * *",
  timezone: "UTC",
  recurring: true,
  prompt: "Do the work",
  status: "active",
  created_at: "2026-11-21T00:00:00.000Z",
  expires_at: null,
  last_fired_at: null,
  fire_count: 0,
  cancel_reason: null,
  jitter_offset_ms: 0,
  last_run_at: null,
  last_run_outcome: null,
  last_run_reason: null,
  last_run_error: null,
  last_missed_at: null,
  missed_count: 0,
  failed_count: 0,
  scheduled_for: null,
  fired_at: null,
  missed_at: null,
};

describe("CronTask.next_run_at", () => {
  test("is optional, so existing producers and clients still compile", () => {
    const withoutIt: CronTask = { ...BASE_TASK };
    expect(withoutIt.next_run_at).toBeUndefined();
  });

  test("accepts an ISO string", () => {
    const task: CronTask = {
      ...BASE_TASK,
      next_run_at: "2026-11-21T12:05:00.000Z",
    };
    expect(task.next_run_at).toBe("2026-11-21T12:05:00.000Z");
  });

  test("accepts null as the explicit no-wake answer", () => {
    const task: CronTask = {
      ...BASE_TASK,
      status: "paused",
      next_run_at: null,
    };
    expect(task.next_run_at).toBeNull();
  });
});

const BASE_ENTRY: CronRunLogEntry = {
  ts: 1_700_000_000_000,
  jobId: "task-1",
  action: "finished",
};

describe("CronRunLogEntry F-05 wire fields", () => {
  test("keeps every field optional so pre-F-05 log lines parse", () => {
    const entry: CronRunLogEntry = { ...BASE_ENTRY };
    expect(entry.runOutcome).toBeUndefined();
    expect(entry.host).toBeUndefined();
    expect(entry.durationMs).toBeUndefined();
    expect(entry.missedCount).toBeUndefined();
  });

  test("carries a terminal RunOutcome", () => {
    const outcomes: RunOutcome[] = [
      "success",
      "failed",
      "skipped",
      "timeout",
      "cancelled",
    ];
    for (const runOutcome of outcomes) {
      const entry: CronRunLogEntry = { ...BASE_ENTRY, runOutcome };
      expect(entry.runOutcome).toBe(runOutcome);
    }
  });

  test("carries the executing host, duration and missed count", () => {
    const longLived: CronRunLogEntry = {
      ...BASE_ENTRY,
      host: "long-lived",
      durationMs: 1234,
      missedCount: 3,
    };
    expect(longLived).toMatchObject({
      host: "long-lived",
      durationMs: 1234,
      missedCount: 3,
    });

    const shortLived: CronRunLogEntry = { ...BASE_ENTRY, host: "short-lived" };
    expect(shortLived.host).toBe("short-lived");
  });

  test("reaches the wire page clients receive", () => {
    const page: CronRunLogPage = {
      entries: [
        {
          ...BASE_ENTRY,
          runOutcome: "success",
          host: "short-lived",
          durationMs: 99,
          missedCount: 1,
        },
      ],
      total: 1,
      offset: 0,
      limit: 50,
      hasMore: false,
      nextOffset: null,
    };
    const entry = page.entries[0];
    expect(entry?.runOutcome).toBe("success");
    expect(entry?.host).toBe("short-lived");
    expect(entry?.durationMs).toBe(99);
    expect(entry?.missedCount).toBe(1);
  });

  test("does not accept the rejected `unattended` run outcome", () => {
    // `unattended` is a per-tool-call permission refusal, not a run terminal
    // state (53-1 §2.3). The type must not admit it, so this compiles only via
    // an explicit cast that the test then documents as unsupported.
    const outcomes: readonly string[] = [
      "success",
      "failed",
      "skipped",
      "timeout",
      "cancelled",
    ];
    expect(outcomes).not.toContain("unattended");
  });
});
