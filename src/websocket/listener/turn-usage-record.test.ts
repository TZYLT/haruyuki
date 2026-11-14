import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStats } from "@/agent/stats";
import { readUsageLedger, usageLedgerPath } from "@/usage/ledger";
import {
  __testResetScheduledRunContext,
  peekScheduledRunContext,
  setScheduledRunContext,
} from "@/usage/scheduled-run-context";
import {
  buildListenerTurnUsageRecord,
  type ListenerTurnLedgerPayload,
  recordListenerTurnUsage,
} from "./turn-usage-record";

const tempRoots: string[] = [];
const originalHome = process.env.HARUYUKI_HOME;

afterEach(async () => {
  __testResetScheduledRunContext();
  if (originalHome === undefined) {
    delete process.env.HARUYUKI_HOME;
  } else {
    process.env.HARUYUKI_HOME = originalHome;
  }
  await Promise.all(
    tempRoots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "haruyuki-turn-usage-record-"));
  tempRoots.push(root);
  process.env.HARUYUKI_HOME = root;
  return root;
}

/** A turn that drained one stream for 2s and spent the given usage. */
function payloadOf(
  overrides: Partial<ListenerTurnLedgerPayload> = {},
): ListenerTurnLedgerPayload {
  const stats = new SessionStats();
  stats.accumulateTrajectory({
    apiDurationMs: 1_500,
    usageDelta: {
      promptTokens: 1_000,
      completionTokens: 500,
      totalTokens: 1_500,
      cachedInputTokens: 250,
      cacheWriteTokens: 50,
      reasoningTokens: 100,
      contextTokens: 64_000,
      stepCount: 0,
    },
    usageCost: {
      input: 0.1,
      cacheRead: 0.2,
      cacheWrite: 0.3,
      output: 0.4,
      total: 1,
    },
    usageSteps: 2,
    usageContext: { system: 8_000, messages: 21_000, tools: 30_000 },
  });
  return {
    agentId: "agent-1",
    conversationId: "conv-1",
    model: "anthropic/claude-sonnet-4-6",
    stopReason: "end_turn",
    wallMs: 2_000,
    stats,
    usage: {
      prompt_tokens: 1_000,
      completion_tokens: 500,
      total_tokens: 1_500,
      cached_input_tokens: 250,
      cache_write_tokens: 50,
      reasoning_tokens: 100,
      step_count: 0,
      context_tokens: 64_000,
    },
    ...overrides,
  };
}

describe("buildListenerTurnUsageRecord", () => {
  test("maps the wire usage and the trajectory onto one record", () => {
    const stats = payloadOf().stats;
    const snapshot = stats.getTrajectorySnapshot();
    const record = buildListenerTurnUsageRecord({
      ...payloadOf(),
      snapshot,
    });

    expect(record.agentId).toBe("agent-1");
    expect(record.model).toBe("anthropic/claude-sonnet-4-6");
    expect(record.prompt).toBe(1_000);
    expect(record.cachedInput).toBe(250);
    expect(record.cacheWrite).toBe(50);
    expect(record.completion).toBe(500);
    expect(record.reasoning).toBe(100);
    // The local path now reports one `step_count` per completed step; this record
    // is built from a drain-level count, so it must not claim zero steps for a
    // one-request turn.
    expect(record.steps).toBe(2);
    expect(record.wallMs).toBe(2_000);
    expect(record.apiMs).toBe(1_500);
    expect(record.contextTokens).toBe(64_000);
    expect(record.contextBreakdown).toEqual({
      system: 8_000,
      messages: 21_000,
      tools: 30_000,
    });
    expect(record.cost?.total).toBe(1);
    expect(record.sessionId).toBe("conv-1");
    expect(record.source).toBe("interactive");
    expect(record.tsHour).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}$/);
  });

  test("a turn with no trajectory writes nothing, and a real one writes once", async () => {
    await makeTempRoot();

    // No stream was drained: there is no spend to record, not even a zero row.
    expect(
      await recordListenerTurnUsage(payloadOf({ stats: new SessionStats() })),
    ).toBe(false);

    // A turn that did drain writes its row; the write ends the trajectory, so a
    // second turn cannot resurrect it.
    expect(await recordListenerTurnUsage(payloadOf())).toBe(true);
    expect(await readUsageLedger({ prune: false })).toHaveLength(1);
  });

  test("a cancelled turn is marked, not silently recorded as finished", () => {
    const record = buildListenerTurnUsageRecord({
      ...payloadOf({ stopReason: "cancelled" }),
      snapshot: payloadOf().stats.getTrajectorySnapshot(),
    });

    expect(record.cancelled).toBe(true);
  });
});

describe("recordListenerTurnUsage", () => {
  test("a turn the scheduler owns writes no row — cron-host already did", async () => {
    await makeTempRoot();
    setScheduledRunContext({
      runId: "run-42",
      taskId: "task-7",
      source: "cron",
      conversationId: "conv-1",
    });

    expect(await recordListenerTurnUsage(payloadOf())).toBe(false);

    expect(await readUsageLedger({ prune: false })).toHaveLength(0);
    // The context is left for the cron path that owns the run.
    expect(peekScheduledRunContext("conv-1")?.runId).toBe("run-42");
  });

  test("a scheduled run for another conversation does not silence this turn", async () => {
    await makeTempRoot();
    setScheduledRunContext({
      runId: "run-other",
      taskId: "task-7",
      source: "cron",
      conversationId: "conv-other",
    });

    expect(await recordListenerTurnUsage(payloadOf())).toBe(true);

    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    expect(records[0]?.sessionId).toBe("conv-1");
  });

  test("one finished turn appends exactly one row", async () => {
    await makeTempRoot();

    const payload = payloadOf();
    expect(await recordListenerTurnUsage(payload)).toBe(true);
    // The same payload reused is the duplicate-finalizer case: the trajectory is
    // already ended, so nothing is appended a second time.
    expect(await recordListenerTurnUsage(payload)).toBe(false);

    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    expect(records[0]?.wallMs).toBe(2_000);
    expect(usageLedgerPath()).toContain("ledger.jsonl");
  });
});
