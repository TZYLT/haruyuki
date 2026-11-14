import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStats } from "@/agent/stats";
import { readUsageLedger } from "@/usage/ledger";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import type { ListenerTransport } from "./transport";
import { finishListenerTurn } from "./turn-terminal";
import {
  buildListenerTurnLedgerPayload,
  createListenerTurnLedgerSink,
  type ListenerTurnLedgerPayload,
} from "./turn-usage-record";

const tempRoots: string[] = [];
const originalHome = process.env.HARUYUKI_HOME;

afterEach(async () => {
  if (originalHome === undefined) {
    delete process.env.HARUYUKI_HOME;
  } else {
    process.env.HARUYUKI_HOME = originalHome;
  }
  await Promise.all(
    tempRoots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

async function makeTempRoot(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "haruyuki-turn-terminal-usage-"));
  tempRoots.push(root);
  process.env.HARUYUKI_HOME = root;
}

function ledgerPayloadOf(): ListenerTurnLedgerPayload {
  const stats = new SessionStats();
  stats.accumulateTrajectory({
    apiDurationMs: 1_200,
    usageDelta: {
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      stepCount: 0,
    },
    usageSteps: 1,
  });
  return buildListenerTurnLedgerPayload({
    agentId: "agent-1",
    conversationId: "conv-1",
    model: "m",
    stopReason: "end_turn",
    wallMs: 2_000,
    stats,
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  });
}

/** The write `finishListenerTurn` fires; the row itself is written off-thread. */
function ledgerSinkOf(): () => void {
  return createListenerTurnLedgerSink(ledgerPayloadOf());
}

/** The write is fire-and-forget, so the assertion waits for it to land. */
async function waitForRecords(count: number): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const records = await readUsageLedger({ prune: false });
    if (records.length >= count) return records.length;
    await Bun.sleep(10);
  }
  return (await readUsageLedger({ prune: false })).length;
}

function makeSocket(sent: string[]): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => sent.push(payload),
  };
}

describe("finishListenerTurn usage ledger", () => {
  test("a finished turn writes exactly one ledger row", async () => {
    await makeTempRoot();
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const sent: string[] = [];
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    const options = {
      turnId: "turn-1",
      stopReason: "end_turn" as const,
      socket: makeSocket(sent),
      runId: "run-1",
      agentId: "agent-1",
      conversationId: "conv-1",
      ledgerUsage: ledgerSinkOf(),
    };

    expect(finishListenerTurn(runtime, lease, options).finished).toBe(true);
    expect(await waitForRecords(1)).toBe(1);

    // A second finalizer on the same lease is the duplicate case.
    expect(finishListenerTurn(runtime, lease, options).finished).toBe(false);
    expect(await waitForRecords(1)).toBe(1);

    const [record] = await readUsageLedger({ prune: false });
    expect(record?.agentId).toBe("agent-1");
    expect(record?.sessionId).toBe("conv-1");
    expect(record?.apiMs).toBe(1_200);
    expect(record?.wallMs).toBe(2_000);
    expect(record?.steps).toBe(1);
  });

  test("a stale lease writes nothing", async () => {
    await makeTempRoot();
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    // The authoritative reset invalidates the lease, exactly as
    // `clearConversationRuntimeState()` does for a conversation that was torn down.
    runtime.turnLifecycle.reset();

    expect(
      finishListenerTurn(runtime, lease, {
        stopReason: "cancelled",
        agentId: "agent-1",
        conversationId: "conv-1",
        ledgerUsage: ledgerSinkOf(),
      }).finished,
    ).toBe(false);

    await Bun.sleep(50);
    expect(await waitForRecords(0)).toBe(0);
  });

  test("the wire usage stays behind its own gate", () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const sent: string[] = [];
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });

    finishListenerTurn(runtime, lease, {
      turnId: "turn-2",
      stopReason: "end_turn",
      socket: makeSocket(sent),
      agentId: "agent-1",
      conversationId: "conv-1",
      // No `usage`: the caller kept the runtime's execution-settings gate.
      // The sink is a no-op here: this case is about the wire payload, and the
      // file-level assertions in `recovery-ledger.test.ts` run under a temp home.
      ledgerUsage: () => {},
    });

    const finished = sent
      .map((payload) => JSON.parse(payload) as Record<string, unknown>)
      .filter((message) => message.type === "turn_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.usage).toBeUndefined();
  });
});
