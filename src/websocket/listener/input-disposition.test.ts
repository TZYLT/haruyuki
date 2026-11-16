import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { tryAcquireFileLock } from "@/utils/file-lock";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { dispatchInboundMessageWhenReady } from "./inbound-dispatch";
import { enqueueInboundUserMessage } from "./inbound-queue";
import {
  type InputDispositionDocument,
  persistInboundInput,
} from "./input-disposition";
import { createRuntime } from "./lifecycle";
import {
  getInputDispositionPath,
  getListenerStateDir,
} from "./listener-state-paths";
import { consumeQueuedTurn, scheduleQueuePump } from "./queue";
import { setActiveRuntime } from "./runtime";
import type { IncomingMessage, StartListenerOptions } from "./types";

/**
 * `input-disposition.json` acceptance (`docs/51-6` §3, §5.2, §7.2).
 *
 * Every case points `HARUYUKI_HOME` at a throwaway directory: the contract's
 * only sanctioned way to relocate user-level harness state, and the reason the
 * path helpers resolve per call instead of at import time.
 */

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let homeDir = "";

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "haruyuki-input-disposition-"));
  process.env.HARUYUKI_HOME = homeDir;
});

afterEach(() => {
  setActiveRuntime(null);
  if (previousHaruyukiHome === undefined) {
    delete process.env.HARUYUKI_HOME;
  } else {
    process.env.HARUYUKI_HOME = previousHaruyukiHome;
  }
  try {
    rmSync(homeDir, { recursive: true, force: true, maxRetries: 10 });
  } catch (error) {
    // A leaked handle must not red an otherwise passing case; surface it.
    console.warn(
      `[input-disposition.test] could not remove ${homeDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
});

class MockSocket {
  readyState: number = WebSocket.OPEN;
  readonly sentPayloads: string[] = [];

  send(payload: string): void {
    this.sentPayloads.push(payload);
  }
}

function makeListenerOptions(connectionId: string): StartListenerOptions {
  return {
    connectionId,
    wsUrl: "wss://example.test/ws",
    deviceId: `${connectionId}-device`,
    connectionName: connectionId,
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

interface ScopedHarness {
  socket: MockSocket;
  options: StartListenerOptions;
  runtime: ReturnType<typeof getOrCreateScopedRuntime>;
  listener: ReturnType<typeof createRuntime>;
}

function createScopedHarness(): ScopedHarness {
  const listener = createRuntime();
  setActiveRuntime(listener);
  const options = makeListenerOptions("conn-ledger");
  const socket = new MockSocket();
  openListenerConnection({
    runtime: listener,
    connectionId: options.connectionId,
    writer: socket as unknown as WebSocket,
    options,
  });
  markListenerConnectionInitialized(listener, options.connectionId);
  subscribeListenerConnection(listener, options.connectionId, {
    agent_id: "agent-ledger",
    conversation_id: "conv-ledger",
  });
  return {
    socket,
    options,
    listener,
    runtime: getOrCreateScopedRuntime(listener, "agent-ledger", "conv-ledger"),
  };
}

function contentInput(
  clientMessageId: string | undefined,
  content = "hello",
): IncomingMessage {
  return {
    type: "message",
    connectionId: "conn-ledger",
    agentId: "agent-ledger",
    conversationId: "conv-ledger",
    messages: [
      {
        role: "user",
        content,
        ...(clientMessageId ? { client_message_id: clientMessageId } : {}),
      },
    ],
  } as IncomingMessage;
}

function readLedger(): InputDispositionDocument {
  return JSON.parse(
    readFileSync(getInputDispositionPath(), "utf-8"),
  ) as InputDispositionDocument;
}

function readLedgerOrUndefined(): InputDispositionDocument | undefined {
  try {
    return readLedger();
  } catch {
    return undefined;
  }
}

async function waitFor(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(2);
  }
  throw new Error(message);
}

describe("persistInboundInput", () => {
  test("two connections retrying one client message id keep exactly one entry", async () => {
    const incoming = contentInput("cm-dup");

    const first = await persistInboundInput(incoming);
    // A second client (or a reconnect) retries the same logical input: the
    // envelope differs, the idempotency key does not, so the ledger must not
    // grow a second row that startup replay would then consume twice.
    const second = await persistInboundInput({
      ...contentInput("cm-dup"),
      connectionId: "conn-other",
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(readLedger().entries).toHaveLength(1);
    expect(readLedger().entries[0]).toMatchObject({
      conversationId: "conv-ledger",
      batchId: "cm-dup",
      clientMessageId: "cm-dup",
    });
    // The duplicate is a confirmation, not a second message: same entry back.
    expect(second.ok && second.entry.receivedAt).toBe(
      first.ok ? first.entry.receivedAt : "",
    );
  });

  test("a corrupt ledger is archived and the next write succeeds", async () => {
    mkdirSync(getListenerStateDir(), { recursive: true });
    writeFileSync(getInputDispositionPath(), '{"v":1,"entries":[');

    const result = await persistInboundInput(contentInput("cm-after-corrupt"));

    expect(result.ok).toBe(true);
    expect(
      readdirSync(getListenerStateDir()).filter((name) =>
        name.includes(".corrupt-"),
      ),
    ).toHaveLength(1);
    expect(readLedger().entries.map((entry) => entry.batchId)).toEqual([
      "cm-after-corrupt",
    ]);
  });

  test("an entry over the injected cap is refused as listener_state_capacity", async () => {
    // The production cap is 21 MiB (a base64 screenshot must fit), so the
    // capacity branch is exercised through the test-only override.
    const result = await persistInboundInput(
      contentInput("cm-over-cap", "x".repeat(8 * 1024)),
      { maxEntryBytes: 1024 },
    );

    expect(result).toEqual({ ok: false, reason: "listener_state_capacity" });
    expect(readLedgerOrUndefined()?.entries ?? []).toHaveLength(0);
  });

  test("a 600 KiB message (pasted screenshot) is stored and reads back", async () => {
    // Above the old 256 KiB cap, far below the 21 MiB production ceiling: this
    // pins the case that used to be rejected with listener_state_capacity.
    const content = "A".repeat(600 * 1024);

    const result = await persistInboundInput(contentInput("cm-image", content));

    expect(result.ok).toBe(true);
    const stored = readLedger().entries[0]?.messages[0] as {
      content?: string;
    };
    expect(stored.content).toHaveLength(content.length);
  });

  test("a held lock reports listener_state_busy, never a silent skip", async () => {
    mkdirSync(getListenerStateDir(), { recursive: true });
    const release = await tryAcquireFileLock(
      `${getInputDispositionPath()}.lock`,
      { timeoutMs: 1_000, reapOnlyDeadOwner: true },
    );
    expect(release).not.toBeNull();
    try {
      const result = await persistInboundInput(contentInput("cm-busy"));
      expect(result).toEqual({ ok: false, reason: "listener_state_busy" });
    } finally {
      await release?.();
    }
    // The refused write left the ledger untouched: no half-written document.
    expect(readLedgerOrUndefined()?.entries ?? []).toHaveLength(0);
  });

  test("a directory in the ledger's place fails with the real errno", async () => {
    // Injected write failure (`docs/51-6` §7.2): rename cannot replace a dir.
    mkdirSync(getInputDispositionPath(), { recursive: true });

    const result = await persistInboundInput(contentInput("cm-write-fail"));

    expect(result.ok).toBe(false);
    const reason = result.ok ? "" : result.reason;
    expect(reason).toMatch(/^listener_state_write_failed:[A-Z]+$/);
  });
});

describe("inbound dispatch acknowledgement", () => {
  test("the entry is on disk before the accepted ack fires", async () => {
    const harness = createScopedHarness();
    const processQueuedTurn = mock(async () => {});
    const acknowledgements: Array<{
      accepted: boolean;
      disposition?: "started" | "queued";
      error?: string;
    }> = [];
    let ledgerAtAck: InputDispositionDocument | undefined;

    dispatchInboundMessageWhenReady({
      listener: harness.listener,
      runtime: harness.runtime,
      incoming: contentInput("cm-order", "persist me first"),
      socket: harness.socket as never,
      options: harness.options,
      processQueuedTurn,
      processIncomingMessage: mock(async () => {}),
      trackListenerError: mock(() => {}),
      onInputAccepted: (result) => {
        acknowledgements.push(result);
        ledgerAtAck = readLedger();
      },
    });

    await waitFor(
      () => acknowledgements.length === 1,
      "content input was never acknowledged",
    );
    expect(ledgerAtAck?.entries.map((entry) => entry.batchId)).toEqual([
      "cm-order",
    ]);
    expect(acknowledgements).toEqual([
      { accepted: true, disposition: "queued" },
    ]);
    await waitFor(
      () => processQueuedTurn.mock.calls.length === 1,
      "queued input was not drained",
    );
    await harness.runtime.messageQueue;
  });

  test("a failed write is acknowledged with its reason and never queued", async () => {
    const harness = createScopedHarness();
    mkdirSync(getInputDispositionPath(), { recursive: true });
    const processQueuedTurn = mock(async () => {});
    const acknowledgements: Array<{
      accepted: boolean;
      disposition?: "started" | "queued";
      error?: string;
    }> = [];

    dispatchInboundMessageWhenReady({
      listener: harness.listener,
      runtime: harness.runtime,
      incoming: contentInput("cm-rejected"),
      socket: harness.socket as never,
      options: harness.options,
      processQueuedTurn,
      processIncomingMessage: mock(async () => {}),
      trackListenerError: mock(() => {}),
      onInputAccepted: (result) => acknowledgements.push(result),
    });

    await waitFor(
      () => acknowledgements.length === 1,
      "content input was never acknowledged",
    );
    expect(acknowledgements).toHaveLength(1);
    expect(acknowledgements[0]?.accepted).toBe(false);
    expect(acknowledgements[0]?.error).toMatch(
      /^listener_state_write_failed:[A-Z]+$/,
    );
    expect(harness.runtime.queueRuntime.length).toBe(0);
    expect(processQueuedTurn).not.toHaveBeenCalled();
    await harness.runtime.messageQueue;
  });

  test("a refused enqueue keeps the entry for startup replay", async () => {
    const harness = createScopedHarness();
    // Fill the queue past its hard ceiling with barrier items, which the soft
    // limit never drops, so the content enqueue below is genuinely refused.
    for (let index = 0; index < 300; index += 1) {
      harness.runtime.queueRuntime.enqueue({
        kind: "approval_result",
        source: "system",
        text: `parked-${index}`,
      } as Parameters<typeof harness.runtime.queueRuntime.enqueue>[0]);
    }
    const trackListenerError = mock(
      (_errorType: string, _error: unknown, _context: string) => {},
    );
    const acknowledgements: Array<{
      accepted: boolean;
      disposition?: "started" | "queued";
      error?: string;
    }> = [];

    dispatchInboundMessageWhenReady({
      listener: harness.listener,
      runtime: harness.runtime,
      incoming: contentInput("cm-retained"),
      socket: harness.socket as never,
      options: harness.options,
      processQueuedTurn: mock(async () => {}),
      processIncomingMessage: mock(async () => {}),
      trackListenerError,
      onInputAccepted: (result) => acknowledgements.push(result),
    });

    await waitFor(
      () => acknowledgements.length === 1,
      "content input was never acknowledged",
    );
    // §3.3: the ack stays `queued`; the ledger entry is the retry evidence.
    expect(acknowledgements).toEqual([
      { accepted: true, disposition: "queued" },
    ]);
    expect(trackListenerError).toHaveBeenCalledTimes(1);
    expect(trackListenerError.mock.calls[0]?.[0]).toBe(
      "listener_state_enqueue_failed",
    );
    expect(readLedger().entries.map((entry) => entry.batchId)).toEqual([
      "cm-retained",
    ]);
    await harness.runtime.messageQueue;
  });
});

describe("dequeue cleanup", () => {
  test("consuming a queued batch removes its ledger entry", async () => {
    const harness = createScopedHarness();
    const incoming = contentInput("cm-dequeued");
    expect((await persistInboundInput(incoming)).ok).toBe(true);
    expect(enqueueInboundUserMessage(harness.runtime, incoming)).toBe(true);
    expect(readLedger().entries).toHaveLength(1);

    const processQueuedTurn = mock(async () => {});
    scheduleQueuePump(
      harness.runtime,
      harness.socket as never,
      harness.options,
      processQueuedTurn,
    );

    await waitFor(
      () => processQueuedTurn.mock.calls.length === 1,
      "queued turn did not drain",
    );
    await waitFor(
      () => (readLedgerOrUndefined()?.entries.length ?? 0) === 0,
      "the consumed entry survived dequeue",
    );
    expect(readLedger().entries).toEqual([]);
  });

  test("consuming a batch retires its ledger entry on every path", async () => {
    // `recovery.ts`, `send.ts` and `turn-approval.ts` dequeue a continuation
    // batch through `consumeQueuedTurn` without going through the pump. If the
    // retirement lives in `drainQueuedMessages` instead of the consume itself,
    // those entries survive the turn and the next start replays the message a
    // second time (`docs/51-6` §3.1 invariant C).
    const harness = createScopedHarness();
    const incoming = contentInput("cm-direct-consume");
    expect((await persistInboundInput(incoming)).ok).toBe(true);
    expect(enqueueInboundUserMessage(harness.runtime, incoming)).toBe(true);

    const consumed = consumeQueuedTurn(harness.runtime);
    expect(consumed?.queuedTurn.messages).toHaveLength(1);

    await waitFor(
      () => (readLedgerOrUndefined()?.entries.length ?? 0) === 0,
      "a batch consumed outside the pump left its ledger entry behind",
    );
    expect(readLedger().entries).toEqual([]);
  });
});
