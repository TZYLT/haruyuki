/**
 * `next_run_at` projection on `cron_list` / `cron_get` (P-12, W3).
 *
 * The value is derived at read time from the registered signal sources — the
 * same `nextSignalDueAt` query the preflight probe uses — so these tests pin
 * both the boundary answers (non-active, non-cron type, broken schedule) and
 * the fact that the handler is what makes the registry non-empty: nothing here
 * registers the cron source except the handler itself.
 *
 * Kept beside the handler rather than in `cron.test.ts` so each file stays a
 * single responsibility; `cron-task-fields.test.ts` owns the F-05 task fields.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type WebSocket from "ws";
import {
  addTask,
  appendCronRunLogForTask,
  clearSignalSources,
  DREAM_PLACEHOLDER_CRON,
  DREAM_TASK_PAYLOAD_VERSION,
  getTask,
  pauseTask,
  readScheduleFile,
  registerSignalSource,
  serializeDreamTaskPayload,
  unregisterSignalSource,
  writeScheduleFile,
} from "@/cron";
import { handleCronCommand } from "@/websocket/listener/commands/cron";
import type { SafeSocketSend } from "@/websocket/listener/commands/types";

const TEST_DIR = path.join(import.meta.dir, "__cron_next_run_at_test_tmp__");
const TEST_BACKEND_DIR = path.join(
  import.meta.dir,
  "__cron_next_run_at_test_backend_tmp__",
);
const originalHome = process.env.HARUYUKI_HOME;
const originalBackendDir = process.env.LETTA_LOCAL_BACKEND_DIR;

let messages: unknown[];
const socket = {} as WebSocket;
const safeSocketSend: SafeSocketSend = (_socket, payload) => {
  messages.push(payload);
  return true;
};

beforeEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  if (existsSync(TEST_BACKEND_DIR))
    rmSync(TEST_BACKEND_DIR, { recursive: true });
  mkdirSync(TEST_DIR, { recursive: true });
  mkdirSync(TEST_BACKEND_DIR, { recursive: true });
  process.env.HARUYUKI_HOME = TEST_DIR;
  process.env.LETTA_LOCAL_BACKEND_DIR = TEST_BACKEND_DIR;
  messages = [];
  // The registry is process-wide (Bun shares one module instance across test
  // files), so start every case from a known-empty one.
  clearSignalSources();
});

afterEach(() => {
  clearSignalSources();
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  if (existsSync(TEST_BACKEND_DIR))
    rmSync(TEST_BACKEND_DIR, { recursive: true });
  if (originalHome) process.env.HARUYUKI_HOME = originalHome;
  else delete process.env.HARUYUKI_HOME;
  if (originalBackendDir) {
    process.env.LETTA_LOCAL_BACKEND_DIR = originalBackendDir;
  } else {
    delete process.env.LETTA_LOCAL_BACKEND_DIR;
  }
});

type SentMessage = {
  type: string;
  request_id?: string;
  success?: boolean;
  error?: string;
  tasks?: Record<string, unknown>[];
  task?: Record<string, unknown> | null;
  found?: boolean;
  page?: { entries: Record<string, unknown>[] };
};

function sent(type: string): SentMessage {
  const message = messages.find(
    (candidate): candidate is SentMessage =>
      typeof candidate === "object" &&
      candidate !== null &&
      (candidate as { type?: string }).type === type,
  );
  if (!message) throw new Error(`no ${type} message was sent`);
  return message;
}

function addRecurringTask(name = "Recurring task") {
  return addTask({
    agent_id: "agent-1",
    conversation_id: "conv-1",
    name,
    description: "Runs repeatedly",
    cron: "*/5 * * * *",
    recurring: true,
    prompt: "Do the work",
  }).task;
}

/** A one-shot whose `scheduled_for` sits on a minute that carries no jitter. */
function nextJitterFreeSlot(): string {
  const slot = new Date(Date.now() + 11 * 60_000);
  slot.setSeconds(0, 0);
  // `computeJitter` only offsets one-shots at :00/:30, so avoid those minutes
  // and the expected instant is exactly `scheduled_for`.
  while (slot.getMinutes() % 30 === 0) slot.setMinutes(slot.getMinutes() + 1);
  return slot.toISOString();
}

function floorToFiveMinutes(ms: number): number {
  return ms - (ms % (5 * 60_000));
}

function ceilToFiveMinutes(ms: number): number {
  const floored = floorToFiveMinutes(ms);
  return floored === ms ? floored : floored + 5 * 60_000;
}

describe("cron_list next_run_at", () => {
  test("an active recurring task reports its next slot as an ISO string", async () => {
    const task = addRecurringTask();
    const before = Date.now();
    await handleCronCommand(
      { type: "cron_list", request_id: "list-1" },
      socket,
      safeSocketSend,
    );
    const after = Date.now();

    const listed = sent("cron_list_response").tasks?.[0];
    expect(listed?.id).toBe(task.id);
    const nextRunAt = listed?.next_run_at;
    expect(typeof nextRunAt).toBe("string");

    // The cron source reports the next 5-minute slot plus this task's jitter
    // (0..29_999 ms for a 5-minute period), so the instant is bounded rather
    // than fixed — but it must sit on that slot grid, never a random time.
    const nextMs = Date.parse(nextRunAt as string);
    expect(Number.isFinite(nextMs)).toBe(true);
    expect(nextMs).toBeGreaterThanOrEqual(floorToFiveMinutes(before));
    expect(nextMs).toBeLessThanOrEqual(ceilToFiveMinutes(after) + 30_000);
  });

  test("a paused task reports null", async () => {
    const task = addRecurringTask();
    pauseTask(task.id);

    await handleCronCommand(
      { type: "cron_list", request_id: "list-1" },
      socket,
      safeSocketSend,
    );

    const listed = sent("cron_list_response").tasks?.[0];
    expect(listed?.status).toBe("paused");
    expect(listed?.next_run_at).toBeNull();
  });

  test("an active one-shot reports its scheduled_for instant", async () => {
    const scheduledFor = nextJitterFreeSlot();
    const task = addTask({
      agent_id: "agent-1",
      conversation_id: "conv-1",
      name: "One-off task",
      description: "Runs once",
      cron: "0 0 * * *",
      recurring: false,
      prompt: "Do the work",
      scheduled_for: new Date(scheduledFor),
    }).task;

    await handleCronCommand(
      { type: "cron_list", request_id: "list-1" },
      socket,
      safeSocketSend,
    );

    expect(sent("cron_list_response").tasks?.[0]?.next_run_at).toBe(
      scheduledFor,
    );
    expect(getTask(task.id)?.scheduled_for).toBe(scheduledFor);
  });

  test("every task carries the field, including ones with no wake", async () => {
    addRecurringTask("active");
    const paused = addRecurringTask("paused");
    pauseTask(paused.id);
    // A dream carrier is owned by the dream source, which is not registered
    // here; the cron source skips it, so its wake is honestly unknown.
    addTask({
      agent_id: "agent-1",
      name: "Dream carrier",
      description: "Dream signal carrier",
      cron: DREAM_PLACEHOLDER_CRON,
      recurring: true,
      prompt: "dream",
      type: "dream",
      target: { kind: "new", hidden: true },
      timeout_minutes: 0,
      payload: serializeDreamTaskPayload({
        version: DREAM_TASK_PAYLOAD_VERSION,
      }),
    });

    await handleCronCommand(
      { type: "cron_list", request_id: "list-1" },
      socket,
      safeSocketSend,
    );

    const tasks = sent("cron_list_response").tasks ?? [];
    expect(tasks).toHaveLength(3);
    for (const task of tasks) {
      expect(task).toHaveProperty("next_run_at");
    }
    expect(tasks.every((task) => typeof task.next_run_at === "string")).toBe(
      false,
    );
    const byName = new Map(tasks.map((task) => [task.name, task]));
    expect(typeof byName.get("active")?.next_run_at).toBe("string");
    expect(byName.get("paused")?.next_run_at).toBeNull();
    expect(byName.get("Dream carrier")?.next_run_at).toBeNull();
  });

  test("a broken cron expression yields null and does not fail the list", async () => {
    addRecurringTask("healthy");
    // `addTask` refuses an invalid expression, so the broken record is written
    // straight into the store the way a hand-edited `schedules.json` would be.
    const data = readScheduleFile();
    const template = data.tasks[0];
    if (!template) throw new Error("expected the healthy task to be stored");
    data.tasks.push({
      ...template,
      id: "broken-cron-task",
      name: "broken",
      cron: "not a cron expression",
    });
    writeScheduleFile(data);

    await handleCronCommand(
      { type: "cron_list", request_id: "list-1" },
      socket,
      safeSocketSend,
    );

    const response = sent("cron_list_response");
    expect(response.success).toBe(true);
    const byName = new Map((response.tasks ?? []).map((t) => [t.name, t]));
    expect(byName.size).toBe(2);
    expect(byName.get("broken")).toMatchObject({ next_run_at: null });
    // The healthy neighbour is unaffected: the guard is per task.
    expect(typeof byName.get("healthy")?.next_run_at).toBe("string");
  });

  test("a source that throws only nulls its own task", async () => {
    const healthy = addRecurringTask("healthy");
    const other = addRecurringTask("other");
    // Simulate a signal source blowing up on one task while the built-in cron
    // source still answers for the rest. The per-task guard must absorb it: a
    // loop-level try/catch would fail the whole list instead.
    registerSignalSource({
      id: "exploding",
      evaluate: () => ({ occurrences: [] }),
      nextDueAt: ({ tasks }) => {
        if (tasks.some((candidate) => candidate.id === other.id)) {
          throw new Error("boom");
        }
        return null;
      },
    });

    await handleCronCommand(
      { type: "cron_list", request_id: "list-1" },
      socket,
      safeSocketSend,
    );

    const response = sent("cron_list_response");
    expect(response.success).toBe(true);
    const byId = new Map((response.tasks ?? []).map((t) => [t.id, t]));
    expect(byId.get(other.id)?.next_run_at).toBeNull();
    expect(typeof byId.get(healthy.id)?.next_run_at).toBe("string");
    unregisterSignalSource("exploding");
  });

  test("a registered dream source supplies a dream carrier's wake", async () => {
    addTask({
      agent_id: "agent-1",
      name: "Dream carrier",
      description: "Dream signal carrier",
      cron: DREAM_PLACEHOLDER_CRON,
      recurring: true,
      prompt: "dream",
      type: "dream",
      target: { kind: "new", hidden: true },
      timeout_minutes: 0,
      payload: serializeDreamTaskPayload({
        version: DREAM_TASK_PAYLOAD_VERSION,
      }),
    });
    registerSignalSource({
      id: "dream",
      evaluate: () => ({ occurrences: [] }),
      nextDueAt: () => new Date("2031-02-03T04:05:06.000Z"),
    });

    await handleCronCommand(
      { type: "cron_list", request_id: "list-1" },
      socket,
      safeSocketSend,
    );

    // Proves the handler asks the whole registry, not just the cron source:
    // the cron source skips `dream` tasks, so only the registry traversal can
    // produce this value.
    expect(sent("cron_list_response").tasks?.[0]?.next_run_at).toBe(
      "2031-02-03T04:05:06.000Z",
    );
  });
});

describe("cron_get next_run_at", () => {
  test("fills the field for a single task", async () => {
    const task = addRecurringTask();

    await handleCronCommand(
      { type: "cron_get", request_id: "get-1", task_id: task.id },
      socket,
      safeSocketSend,
    );

    const response = sent("cron_get_response");
    expect(response.found).toBe(true);
    expect(typeof response.task?.next_run_at).toBe("string");
  });

  test("reports null for a paused task", async () => {
    const task = addRecurringTask();
    pauseTask(task.id);

    await handleCronCommand(
      { type: "cron_get", request_id: "get-1", task_id: task.id },
      socket,
      safeSocketSend,
    );

    expect(sent("cron_get_response").task?.next_run_at).toBeNull();
  });

  test("keeps found=false and a null task for an unknown id", async () => {
    await handleCronCommand(
      { type: "cron_get", request_id: "get-1", task_id: "no-such-task" },
      socket,
      safeSocketSend,
    );

    const response = sent("cron_get_response");
    expect(response.success).toBe(true);
    expect(response.found).toBe(false);
    expect(response.task).toBeNull();
  });
});

describe("cron_runs wire fields", () => {
  test("carries the run-log fields the type now declares", async () => {
    const task = addRecurringTask();
    appendCronRunLogForTask(task, {
      status: "ok",
      runOutcome: "success",
      host: "long-lived",
      durationMs: 4321,
      missedCount: 2,
      summary: "ran",
    });

    await handleCronCommand(
      { type: "cron_runs", request_id: "runs-1", task_id: task.id },
      socket,
      safeSocketSend,
    );

    const entry = sent("cron_runs_response").page?.entries[0];
    expect(entry).toMatchObject({
      jobId: task.id,
      action: "finished",
      status: "ok",
      runOutcome: "success",
      host: "long-lived",
      durationMs: 4321,
      missedCount: 2,
    });
  });
});
