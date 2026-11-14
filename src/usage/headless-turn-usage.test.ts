/**
 * B-01b: headless's own ledger row, and the tag gate that keeps it from a
 * second write.
 *
 * The gate is the whole point of this module: a headless process that was
 * launched as an automated child (reflection, dream, scheduled run) must not
 * also record an interactive row for the turn its own automated writer bills.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordAutomatedTurnUsage } from "@/usage/automated";
import {
  type HeadlessTurnUsageBuffers,
  type HeadlessTurnUsageInput,
  recordHeadlessTurnUsage,
} from "@/usage/headless-turn-usage";
import { readUsageLedger } from "@/usage/ledger";
import {
  __testResetScheduledRunContext,
  peekScheduledRunContext,
  setScheduledRunContext,
} from "@/usage/scheduled-run-context";
import {
  USAGE_RUN_ID_ENV,
  USAGE_SOURCE_ENV,
} from "@/utils/subagent-launch-marker";

const tempRoots: string[] = [];
const originalHome = process.env.HARUYUKI_HOME;

afterEach(async () => {
  __testResetScheduledRunContext();
  if (originalHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = originalHome;
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "haruyuki-headless-usage-"));
  tempRoots.push(root);
  process.env.HARUYUKI_HOME = root;
  return root;
}

/** The drained stream's buffer, as the REPL leaves it for one turn. */
function buffersOf(
  overrides: Partial<HeadlessTurnUsageBuffers["usage"]> = {},
): HeadlessTurnUsageBuffers {
  return {
    usage: {
      promptTokens: 1_200,
      cachedInputTokens: 300,
      cacheWriteTokens: 40,
      completionTokens: 600,
      reasoningTokens: 120,
      stepCount: 0,
      contextTokens: 55_000,
      ...overrides,
    },
  };
}

function inputOf(
  overrides: Partial<HeadlessTurnUsageInput> = {},
): HeadlessTurnUsageInput {
  return {
    env: {},
    agentId: "agent-headless",
    conversationId: "conv-headless",
    model: "anthropic/claude-sonnet-4-6",
    wallMs: 4_500,
    cancelled: false,
    buffers: buffersOf(),
    ...overrides,
  };
}

describe("recordHeadlessTurnUsage", () => {
  test("an interactive turn appends exactly one row with the turn's numbers", async () => {
    await makeTempRoot();

    expect(await recordHeadlessTurnUsage(inputOf())).toBe(true);

    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record?.agentId).toBe("agent-headless");
    expect(record?.sessionId).toBe("conv-headless");
    expect(record?.model).toBe("anthropic/claude-sonnet-4-6");
    expect(record?.prompt).toBe(1_200);
    expect(record?.cachedInput).toBe(300);
    expect(record?.cacheWrite).toBe(40);
    expect(record?.completion).toBe(600);
    expect(record?.reasoning).toBe(120);
    expect(record?.contextTokens).toBe(55_000);
    expect(record?.wallMs).toBe(4_500);
    expect(record?.apiMs).toBe(0);
    expect(record?.source).toBe("interactive");
    // A user-driven turn never carries the automated-run fields.
    expect(record?.outcome).toBeUndefined();
    expect(record?.cancelled).toBeUndefined();
  });

  test("a turn the user stopped is recorded, marked cancelled", async () => {
    await makeTempRoot();

    expect(await recordHeadlessTurnUsage(inputOf({ cancelled: true }))).toBe(
      true,
    );

    const [record] = await readUsageLedger({ prune: false });
    expect(record?.cancelled).toBe(true);
    expect(record?.source).toBe("interactive");
  });

  test("a tagged automated child writes no interactive row — its own writer owns it", async () => {
    await makeTempRoot();
    const env = {
      [USAGE_SOURCE_ENV]: "reflection",
      [USAGE_RUN_ID_ENV]: "run-refl-1",
    } as NodeJS.ProcessEnv;

    expect(await recordHeadlessTurnUsage(inputOf({ env }))).toBe(false);
    expect(await readUsageLedger({ prune: false })).toHaveLength(0);

    // The automated writer is the one that bills this turn: one row, tagged.
    expect(
      await recordAutomatedTurnUsage({
        env,
        agentId: "agent-headless",
        model: "anthropic/claude-sonnet-4-6",
        sessionId: "conv-headless",
        outcome: "completed",
        usage: {
          prompt: 1_200,
          cachedInput: 300,
          cacheWrite: 40,
          completion: 600,
          reasoning: 120,
          steps: 0,
        },
        wallMs: 4_500,
        apiMs: 0,
      }),
    ).toBe(true);

    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    expect(records[0]?.source).toBe("reflection");
    expect(records[0]?.runId).toBe("run-refl-1");
  });

  test("an untagged process reads as interactive even with an empty env", async () => {
    await makeTempRoot();

    expect(
      await recordHeadlessTurnUsage(inputOf({ env: {} as NodeJS.ProcessEnv })),
    ).toBe(true);

    const [record] = await readUsageLedger({ prune: false });
    expect(record?.source).toBe("interactive");
  });

  test("an unreported step count stays zero instead of being invented", async () => {
    await makeTempRoot();

    await recordHeadlessTurnUsage(
      inputOf({ buffers: buffersOf({ stepCount: 0 }) }),
    );

    const [record] = await readUsageLedger({ prune: false });
    expect(record?.steps).toBe(0);
  });

  test("a turn the scheduler owns writes no row — cron-host already did", async () => {
    await makeTempRoot();
    setScheduledRunContext({
      runId: "run-7",
      taskId: "task-7",
      source: "cron",
      conversationId: "conv-headless",
    });

    expect(await recordHeadlessTurnUsage(inputOf())).toBe(false);

    expect(await readUsageLedger({ prune: false })).toHaveLength(0);
    // The context is left for the run that owns it.
    expect(peekScheduledRunContext("conv-headless")?.runId).toBe("run-7");
  });

  test("a scheduled run for another conversation does not silence this turn", async () => {
    await makeTempRoot();
    setScheduledRunContext({
      runId: "run-other",
      taskId: "task-7",
      source: "cron",
      conversationId: "conv-other",
    });

    expect(await recordHeadlessTurnUsage(inputOf())).toBe(true);

    const records = await readUsageLedger({ prune: false });
    expect(records).toHaveLength(1);
    expect(records[0]?.sessionId).toBe("conv-headless");
  });

  test("an unresolvable model is recorded as unknown, not dropped", async () => {
    await makeTempRoot();

    expect(await recordHeadlessTurnUsage(inputOf({ model: null }))).toBe(true);

    const [record] = await readUsageLedger({ prune: false });
    expect(record?.model).toBe("unknown");
  });
});

describe("headless bidirectional wiring", () => {
  test("the REPL calls the interactive writer next to the automated one", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(
      fileURLToPath(new URL("../headless.ts", import.meta.url)),
      "utf-8",
    );

    // Scope the search to the REPL: the one-shot path also calls the automated
    // writer, so a file-wide `indexOf` would compare across two functions and
    // assert nothing about this pair.
    const replStart = source.indexOf("async function runBidirectionalMode(");
    expect(replStart).toBeGreaterThan(-1);
    const repl = source.slice(replStart);

    // Both writers are called from the same turn ending, in that order: the
    // tagged child is billed by the automated writer, everyone else by the
    // interactive one, and the tag gate is what makes them exclusive.
    const automatedAt = repl.indexOf("await recordAutomatedTurnUsage({");
    const interactiveAt = repl.indexOf("await recordHeadlessTurnUsage({");
    expect(automatedAt).toBeGreaterThan(-1);
    expect(interactiveAt).toBeGreaterThan(automatedAt);
    expect(source).toContain(
      'import { recordHeadlessTurnUsage } from "@/usage/headless-turn-usage"',
    );
  });
});
