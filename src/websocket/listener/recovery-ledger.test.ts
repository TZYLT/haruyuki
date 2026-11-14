/**
 * The per-turn ledger has to see every terminal outcome, including the ones that
 * end inside approval recovery.
 *
 * These tests drive the real drain and terminal helpers against a temp
 * `HARUYUKI_HOME` and count rows in the ledger file, so a dropped recovery write
 * is a failing assertion rather than a number nobody looks at. `finishListenerTurn`
 * takes `ledgerUsage` as a required option; omitting the sink at any terminal site
 * is a compile error (`bun run typecheck`), and each case below pins the row.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { createBuffers } from "@/cli/helpers/accumulator";
import { drainStream } from "@/cli/helpers/stream";
import type { StopReasonType } from "@/types/protocol_v2";
import { readUsageLedger, type UsageRecord } from "@/usage/ledger";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import {
  drainRecoveryStreamWithEmission,
  finalizeHandledRecoveryTurn,
} from "./recovery";
import { resolveStaleApprovals } from "./send";
import type { ListenerTransport } from "./transport";
import type { TurnLease } from "./turn-lifecycle";
import { createTurnInputSender } from "./turn-send";
import { finishListenerTurn } from "./turn-terminal";
import {
  accumulateListenerTurnUsage,
  createListenerTurnAccounting,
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
  const root = await mkdtemp(join(tmpdir(), "haruyuki-recovery-ledger-"));
  tempRoots.push(root);
  process.env.HARUYUKI_HOME = root;
}

function streamOf(
  chunks: LettaStreamingResponse[],
): Stream<LettaStreamingResponse> {
  const stream = {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
  return stream as unknown as Stream<LettaStreamingResponse>;
}

/** One provider request's reported spend. */
function usageChunk(): LettaStreamingResponse {
  return {
    message_type: "usage_statistics",
    prompt_tokens: 80,
    completion_tokens: 20,
    total_tokens: 100,
    step_count: 1,
  } as LettaStreamingResponse;
}

function stopChunk(stopReason: StopReasonType): LettaStreamingResponse {
  return {
    message_type: "stop_reason",
    stop_reason: stopReason,
  } as LettaStreamingResponse;
}

function makeSocket(sent: string[]): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => sent.push(payload),
  };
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

/**
 * One turn's accounting, shaped exactly like `turn.ts`: a live `SessionStats`
 * folded by each drain, the buffers the ledger reads its totals from, and the
 * sink factory the terminal helper takes.
 */
function makeTurnAccounting() {
  const buffers = createBuffers("agent-1");
  const accounting = createListenerTurnAccounting({
    agentId: "agent-1",
    conversationId: "conv-1",
    getModel: () => "model-1",
    buffers,
  });
  /** The turn's own drain, the way `turn.ts` accumulates before it finalizes. */
  const drainOwnStream = async (lease: TurnLease): Promise<void> => {
    const result = await drainStream(
      streamOf([usageChunk(), stopChunk("end_turn")]),
      buffers,
      () => {},
      lease.signal,
    );
    accumulateListenerTurnUsage(accounting.stats, buffers, result);
  };
  return { ...accounting, drainOwnStream };
}

function expectSpend(record: UsageRecord | undefined): void {
  expect(record?.agentId).toBe("agent-1");
  expect(record?.sessionId).toBe("conv-1");
  expect(record?.model).toBe("model-1");
  expect(record?.prompt).toBe(80);
  expect(record?.completion).toBe(20);
  expect(record?.steps).toBe(1);
}

describe("listener turn ledger terminal outcomes", () => {
  test.each([
    { stopReason: "end_turn" as const, cancelled: false },
    { stopReason: "cancelled" as const, cancelled: true },
    { stopReason: "error" as const, cancelled: false },
  ])(
    "a finished $stopReason turn appends exactly one row",
    async ({ stopReason, cancelled }) => {
      await makeTempRoot();
      const runtime = getOrCreateScopedRuntime(
        createRuntime(),
        "agent-1",
        "conv-1",
      );
      const lease = runtime.turnLifecycle.begin({
        origin: "message",
        workingDirectory: process.cwd(),
      });
      const accounting = makeTurnAccounting();
      await accounting.drainOwnStream(lease);

      const transition = finishListenerTurn(runtime, lease, {
        stopReason,
        socket: makeSocket([]),
        agentId: "agent-1",
        conversationId: "conv-1",
        ledgerUsage: accounting.ledgerUsage(stopReason),
      });

      expect(transition.finished).toBe(true);
      expect(await waitForRecords(1)).toBe(1);
      const [record] = await readUsageLedger({ prune: false });
      expectSpend(record);
      expect(record?.cancelled === true).toBe(cancelled);
    },
  );

  test("a recovered drain that ends the turn appends exactly one row", async () => {
    await makeTempRoot();
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const sent: string[] = [];
    const socket = makeSocket(sent);
    const lease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: process.cwd(),
    });
    const accounting = makeTurnAccounting();

    const drainResult = await drainRecoveryStreamWithEmission(
      streamOf([usageChunk(), stopChunk("end_turn")]),
      socket,
      runtime,
      {
        agentId: "agent-1",
        conversationId: "conv-1",
        turnLease: lease,
        recordUsage: accounting.recordRecoveryUsage,
      },
    );

    expect(drainResult.stopReason).toBe("end_turn");
    const transition = finalizeHandledRecoveryTurn(runtime, socket, lease, {
      drainResult,
      agentId: "agent-1",
      conversationId: "conv-1",
      turnId: "turn-recovered",
      ledgerUsage: accounting.ledgerUsage,
    });

    expect(transition.finished).toBe(true);
    expect(await waitForRecords(1)).toBe(1);
    const [record] = await readUsageLedger({ prune: false });
    expectSpend(record);
    // The recovery row is the same turn's row, not a second one.
    expect(record?.cancelled).toBeUndefined();

    // A duplicate finalizer is the exact-once case: the lease already settled, so
    // the second call must not write another row.
    expect(
      finalizeHandledRecoveryTurn(runtime, socket, lease, {
        drainResult,
        agentId: "agent-1",
        conversationId: "conv-1",
        turnId: "turn-recovered",
        ledgerUsage: accounting.ledgerUsage,
      }).finished,
    ).toBe(false);
    expect(await waitForRecords(1)).toBe(1);
  });

  test("the sender factory bills a recovered terminal to the turn", async () => {
    await makeTempRoot();
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const sent: string[] = [];
    const socket = makeSocket(sent);
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    const accounting = makeTurnAccounting();
    let terminalFinished: boolean | undefined;
    const sender = createTurnInputSender({
      conversationId: "conv-1",
      agentId: "agent-1",
      socket,
      runtime,
      turnLease: lease,
      buildSendOptions: () => ({}) as never,
      onTerminal: (transition) => {
        terminalFinished = transition.finished;
      },
      getTurnId: () => "turn-sender-recovered",
      accounting,
    });

    const drainResult = await drainRecoveryStreamWithEmission(
      streamOf([usageChunk(), stopChunk("end_turn")]),
      socket,
      runtime,
      {
        agentId: "agent-1",
        conversationId: "conv-1",
        turnLease: lease,
        recordUsage: accounting.recordRecoveryUsage,
      },
    );

    expect(sender.accept({ kind: "terminal", drainResult })).toBeNull();
    expect(terminalFinished).toBe(true);
    expect(await waitForRecords(1)).toBe(1);
    const [record] = await readUsageLedger({ prune: false });
    expectSpend(record);
  });

  test("a pre-stream approval recovery bills its drain to the turn", async () => {
    await makeTempRoot();
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    runtime.agentId = "agent-1";
    runtime.conversationId = "conv-1";
    const socket = makeSocket([]);
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    const accounting = makeTurnAccounting();
    const approval = {
      toolCallId: "call-1",
      toolName: "Bash",
      toolArgs: '{"command":"pwd"}',
    };

    // `resolveStaleApprovals` owns the drain; it has to hand the turn's sink to
    // `drainRecoveryStreamWithEmission` or the recovered spend is lost.
    const drainResult = await resolveStaleApprovals(runtime, socket, lease, {
      retrieveAgent: async () => ({ id: "agent-1" }) as never,
      getResumeData: async () => ({
        pendingApproval: approval,
        pendingApprovals: [approval],
        messageHistory: [],
      }),
      prepareToolExecutionContext: (async () =>
        ({
          toolset: "codex",
          toolsetPreference: "auto",
          preparedToolContext: {
            contextId: "context-1",
            loadedToolNames: [],
            clientTools: [],
            clientSkills: [],
          },
        }) as never) as never,
      sendApprovalContinuation: async () => ({
        kind: "stream" as const,
        stream: streamOf([usageChunk(), stopChunk("end_turn")]),
      }),
      recordUsage: accounting.recordRecoveryUsage,
    });

    expect(drainResult?.stopReason).toBe("end_turn");
    // The round's spend is already folded, before the terminal helper runs.
    expect(accounting.stats.getTrajectorySnapshot()?.usageSteps).toBe(1);
    const transition = finalizeHandledRecoveryTurn(runtime, socket, lease, {
      drainResult: drainResult as NonNullable<typeof drainResult>,
      agentId: "agent-1",
      conversationId: "conv-1",
      turnId: "turn-pre-stream-recovery",
      ledgerUsage: accounting.ledgerUsage,
    });

    expect(transition.finished).toBe(true);
    expect(await waitForRecords(1)).toBe(1);
    const [record] = await readUsageLedger({ prune: false });
    expectSpend(record);
  });

  test("an interrupted recovery drain still appends its cancelled row", async () => {
    await makeTempRoot();
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const socket = makeSocket([]);
    const lease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: process.cwd(),
    });
    const accounting = makeTurnAccounting();

    // The model answered once, then the user cancelled: the drain ends cancelled
    // with the spend it already saw.
    const interrupted: Stream<LettaStreamingResponse> = {
      async *[Symbol.asyncIterator]() {
        yield usageChunk();
        runtime.turnLifecycle.requestCancellation();
      },
    } as unknown as Stream<LettaStreamingResponse>;

    const drainResult = await drainRecoveryStreamWithEmission(
      interrupted,
      socket,
      runtime,
      {
        agentId: "agent-1",
        conversationId: "conv-1",
        turnLease: lease,
        recordUsage: accounting.recordRecoveryUsage,
      },
    );

    expect(drainResult.stopReason).toBe("cancelled");
    expect(runtime.turnLifecycle.kind).toBe("cancelling");
    const transition = finalizeHandledRecoveryTurn(runtime, socket, lease, {
      drainResult,
      agentId: "agent-1",
      conversationId: "conv-1",
      turnId: "turn-recovered-cancelled",
      ledgerUsage: accounting.ledgerUsage,
    });

    expect(transition.finished).toBe(true);
    expect(await waitForRecords(1)).toBe(1);
    const [record] = await readUsageLedger({ prune: false });
    expectSpend(record);
    // `stop_reason` is not a ledger column; `cancelled` is the field it drives.
    expect(record?.cancelled).toBe(true);
  });
});
