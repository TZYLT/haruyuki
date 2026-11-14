import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TrajectoryStatsSnapshot } from "@/agent/stats";
import { SessionStats } from "@/agent/stats";
import { readUsageLedger, usageLedgerPath } from "@/usage/ledger";
import {
  __testResetScheduledRunContext,
  peekScheduledRunContext,
  setScheduledRunContext,
} from "@/usage/scheduled-run-context";
import { appendTurnUsageFromSnapshot } from "./turn-usage";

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
  const root = await mkdtemp(join(tmpdir(), "haruyuki-turn-usage-"));
  tempRoots.push(root);
  process.env.HARUYUKI_HOME = root;
  return root;
}

function snapshotOf(
  overrides: Partial<TrajectoryStatsSnapshot> = {},
): TrajectoryStatsSnapshot {
  return {
    trajectoryStartMs: 0,
    wallMs: 4_000,
    workMs: 3_000,
    apiMs: 3_000,
    localMs: 0,
    stepCount: 0,
    tokens: 0,
    usage: {
      promptTokens: 1_000,
      completionTokens: 500,
      totalTokens: 1_500,
      cachedInputTokens: 3_000,
      cacheWriteTokens: 200,
      reasoningTokens: 100,
      contextTokens: 84_000,
      stepCount: 0,
    },
    usageSteps: 2,
    cost: {
      input: 0.1,
      cacheRead: 0.2,
      cacheWrite: 0.3,
      output: 0.4,
      total: 1,
    },
    ...overrides,
  } satisfies TrajectoryStatsSnapshot;
}

describe("appendTurnUsageFromSnapshot", () => {
  test("maps the turn snapshot onto one ledger record", async () => {
    await makeTempRoot();

    expect(
      await appendTurnUsageFromSnapshot(snapshotOf(), {
        agentId: "agent-1",
        conversationId: "conv-1",
        model: "anthropic/claude-sonnet-4-6",
      }),
    ).toBe(true);

    const records = await readUsageLedger();
    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record?.agentId).toBe("agent-1");
    expect(record?.model).toBe("anthropic/claude-sonnet-4-6");
    expect(record?.prompt).toBe(1_000);
    expect(record?.cachedInput).toBe(3_000);
    expect(record?.cacheWrite).toBe(200);
    expect(record?.completion).toBe(500);
    expect(record?.reasoning).toBe(100);
    expect(record?.steps).toBe(2);
    expect(record?.wallMs).toBe(4_000);
    expect(record?.apiMs).toBe(3_000);
    expect(record?.contextTokens).toBe(84_000);
    expect(record?.sessionId).toBe("conv-1");
    expect(record?.source).toBe("interactive");
  });

  test("a missing identity is recorded as such rather than dropped", async () => {
    await makeTempRoot();

    await appendTurnUsageFromSnapshot(snapshotOf(), {
      agentId: null,
      model: null,
    });

    const [record] = await readUsageLedger();
    expect(record?.agentId).toBe("unknown");
    expect(record?.model).toBe("unknown");
    expect(record?.sessionId).toBeUndefined();
  });

  test("the row carries the turn's summed segments, not the last drain's", async () => {
    await makeTempRoot();

    // Two drains in one turn: an approval continuation starts a second stream.
    // `SessionStats` is what sums them, and the writer receives that one ended
    // snapshot — so a turn that needed two streams still appends exactly one row.
    const stats = new SessionStats();
    stats.accumulateTrajectory({
      apiDurationMs: 1_200,
      usageCost: {
        input: 0.1,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0.2,
        total: 0.3,
      },
      usageSteps: 2,
    });
    stats.accumulateTrajectory({
      apiDurationMs: 800,
      usageCost: {
        input: 0.4,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0.5,
        total: 0.9,
      },
      usageSteps: 1,
    });
    const snapshot = stats.endTrajectory();
    expect(snapshot).not.toBeNull();

    await appendTurnUsageFromSnapshot(snapshot as TrajectoryStatsSnapshot, {
      agentId: "agent-1",
      model: "m",
    });

    const records = await readUsageLedger();
    expect(records).toHaveLength(1);
    // Both segments counted once: 1_200 + 800 ms and 0.3 + 0.9.
    expect(records[0]?.apiMs).toBe(2_000);
    expect(records[0]?.steps).toBe(3);
    expect(records[0]?.cost?.total).toBeCloseTo(1.2, 10);
  });

  test("a scheduled turn is tagged, and consuming it is the runner's signal", async () => {
    await makeTempRoot();
    setScheduledRunContext({
      runId: "run-42",
      taskId: "task-7",
      source: "cron",
      conversationId: "conv-9",
    });

    await appendTurnUsageFromSnapshot(
      snapshotOf(),
      { agentId: "agent-1", conversationId: "conv-9", model: "m" },
      { outcome: "failed" },
    );

    const [record] = await readUsageLedger();
    expect(record?.source).toBe("cron");
    expect(record?.runId).toBe("run-42");
    expect(record?.outcome).toBe("failed");
    expect(peekScheduledRunContext("conv-9")).toBeNull();
  });

  test("a cancelled turn is marked", async () => {
    await makeTempRoot();

    await appendTurnUsageFromSnapshot(
      snapshotOf(),
      { agentId: "agent-1", model: "m" },
      { cancelled: true },
    );

    const [record] = await readUsageLedger();
    expect(record?.cancelled).toBe(true);
  });
});

describe("turn usage ledger contention", () => {
  test("a lock that cannot be taken drops the row instead of throwing", async () => {
    await makeTempRoot();

    // A sibling lock file held by "another writer": the append may wait, but not
    // forever. With a pinned timeout it gives up and reports a drop.
    const ledgerPath = usageLedgerPath();
    await mkdir(dirname(ledgerPath), { recursive: true });
    await writeFile(`${ledgerPath}.lock`, "1\n", "utf8");

    const won = await appendTurnUsageFromSnapshot(
      snapshotOf(),
      { agentId: "agent-1", model: "m" },
      { lockTimeoutMs: 1 },
    );
    expect(won).toBe(false);
    // Nothing was written, and nothing was thrown into the caller's turn.
    expect(await readUsageLedger({ prune: false })).toHaveLength(0);
  });
});
