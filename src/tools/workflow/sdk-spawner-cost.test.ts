/**
 * Cost accounting for SDK-backed subagents.
 *
 * The Agent SDK prices a whole turn on its `result` message
 * (`SDKResultMessage.totalCostUsd`). Two rules follow, and both are load-bearing
 * for the budget check that consumes this: a reported price is summed, and a
 * missing price marks the turn `unpriced` instead of contributing 0 — an
 * unpriceable turn is unknown spend, not free spend.
 */

import { describe, expect, test } from "bun:test";
import { createSdkSpawner, type SdkSpawnerConfig } from "./sdk-spawner.ts";
import type {
  SdkClient,
  SdkQuery,
  SdkStreamMessage,
  SubagentRequest,
} from "./types.ts";

const CONFIG: SdkSpawnerConfig = {
  parentAgentId: "agent-parent",
  model: "openai/gpt-5.6-luna",
};

function request(): SubagentRequest {
  return { prompt: "inspect the repository", options: {}, callIndex: 0 };
}

function completedQuery(messages: SdkStreamMessage[]): SdkQuery {
  return {
    conversationId: "conv-worker",
    agentId: null,
    async *[Symbol.asyncIterator]() {
      yield* messages;
    },
    async interrupt() {},
    close() {},
  };
}

function fakeClient(messages: SdkStreamMessage[]): SdkClient {
  return { query: () => completedQuery(messages) };
}

/**
 * A query that yields `messages` and then waits for its interrupt, so a test
 * can stop a turn after the usage event but before any result message.
 */
function interruptibleQuery(messages: SdkStreamMessage[]): SdkQuery {
  let release!: () => void;
  let closed = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    conversationId: "conv-worker",
    agentId: null,
    async *[Symbol.asyncIterator]() {
      yield* messages;
      await gate;
    },
    async interrupt() {
      release();
    },
    close() {
      if (!closed) {
        closed = true;
        release();
      }
    },
  };
}

const USAGE_EVENT = (totalTokens: number): SdkStreamMessage => ({
  type: "stream_event",
  event: { message_type: "usage_statistics", total_tokens: totalTokens },
});

describe("sdk-spawner cost accounting", () => {
  test("sums the price a result message reports", async () => {
    const spawner = createSdkSpawner(
      fakeClient([
        USAGE_EVENT(1_200),
        { type: "result", success: true, result: "done", totalCostUsd: 0.25 },
      ]),
      CONFIG,
    );

    const outcome = await spawner(request(), new AbortController().signal);

    expect(outcome.totalTokens).toBe(1_200);
    expect(outcome.totalCostUsd).toBe(0.25);
    // A priced turn is not "unpriced": the flag must not be set defensively.
    expect(outcome.unpriced).toBeUndefined();
  });

  test("marks a result without a price as unpriced instead of billing 0", async () => {
    const spawner = createSdkSpawner(
      fakeClient([
        USAGE_EVENT(800),
        { type: "result", success: true, result: "done" },
      ]),
      CONFIG,
    );

    const outcome = await spawner(request(), new AbortController().signal);

    expect(outcome.totalTokens).toBe(800);
    // No price was observed; 0 would claim the turn was free.
    expect(outcome.totalCostUsd).toBeUndefined();
    expect(outcome.unpriced).toBe(true);
  });

  test("a stopped turn keeps its tokens and stays flagged as unpriced", async () => {
    const controller = new AbortController();
    const spawner = createSdkSpawner(
      { query: () => interruptibleQuery([USAGE_EVENT(900)]) },
      CONFIG,
    );
    let burned = false;
    const pending = spawner(request(), controller.signal, {
      onUsage: () => {
        burned = true;
      },
    });
    while (!burned) await Bun.sleep(1);
    controller.abort();

    const outcome = await pending;

    expect(outcome.failed).toBe(true);
    expect(outcome.totalTokens).toBe(900);
    // The turn never received a result message, so its spend has no price.
    expect(outcome.totalCostUsd).toBeUndefined();
    expect(outcome.unpriced).toBe(true);
  });

  test("a call reports only its own turn's price and flag", async () => {
    const replies: SdkStreamMessage[][] = [
      [USAGE_EVENT(10), { type: "result", success: true, result: "ok" }],
      [
        USAGE_EVENT(20),
        { type: "result", success: true, result: "ok", totalCostUsd: 0.5 },
      ],
    ];
    let call = 0;
    const client: SdkClient = {
      query: () => completedQuery(replies[call++] ?? []),
    };
    const spawner = createSdkSpawner(client, CONFIG);

    const unpricedTurn = await spawner(request(), new AbortController().signal);
    const pricedTurn = await spawner(request(), new AbortController().signal);

    // The run-level ledger lives in the engine: each call reports one turn and
    // neither leaks the other's price or `unpriced` flag.
    expect(unpricedTurn.totalCostUsd).toBeUndefined();
    expect(unpricedTurn.unpriced).toBe(true);
    expect(pricedTurn.totalCostUsd).toBe(0.5);
    expect(pricedTurn.unpriced).toBeUndefined();
  });
});
