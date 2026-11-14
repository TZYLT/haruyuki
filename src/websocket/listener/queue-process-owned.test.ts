import { afterEach, describe, expect, test } from "bun:test";
import WebSocket from "ws";
import {
  getOrCreateProcessTransport,
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { dispatchInboundMessageWhenReady } from "./inbound-dispatch";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import { scheduleQueuePump } from "./queue";
import { setActiveRuntime } from "./runtime";
import type { IncomingMessage, StartListenerOptions } from "./types";

// An HTTP request (OpenAI-compatible bridge) owns its turn's output through
// in-process observers, so its queued turn must drain without an open socket or
// a subscribed relay client. The pump transport resolves that case early; every
// other queued turn keeps waiting for a live recipient.

class MockSocket {
  readyState: number = WebSocket.OPEN;
  sentPayloads: string[] = [];

  send(payload: string): void {
    this.sentPayloads.push(payload);
  }
}

function makeOptions(connectionId: string): StartListenerOptions {
  return {
    connectionId,
    wsUrl: "wss://example.test/ws",
    deviceId: "device-process-owned",
    connectionName: "listener-process-owned",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

function queuedMessage(content: string) {
  return {
    type: "message" as const,
    agentId: "agent-1",
    conversationId: "conv-1",
    messages: [{ role: "user" as const, content }],
  };
}

async function waitFor(predicate: () => boolean, message: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(1);
  }
  throw new Error(message);
}

afterEach(() => {
  setActiveRuntime(null);
});

describe("process-owned queue pump transport", () => {
  test("an HTTP-owned turn drains with no connection at all", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const options = makeOptions("openai-api");
    setActiveRuntime(listener);
    expect(
      enqueueInboundUserMessage(runtime, {
        ...queuedMessage("http request"),
        noCoalesce: true,
        processOwnedTurn: true,
      }),
    ).toBe(true);
    const processed: IncomingMessage[] = [];

    scheduleQueuePump(
      runtime,
      getOrCreateProcessTransport(listener),
      options,
      async (turn) => {
        processed.push(turn);
      },
    );
    await waitFor(
      () => processed.length === 1,
      "the process-owned turn did not drain",
    );
    await runtime.messageQueue;

    expect(processed[0]?.processOwnedTurn).toBe(true);
    expect(processed[0]?.messages).toMatchObject(
      queuedMessage("http request").messages,
    );
    expect(runtime.queueRuntime.length).toBe(0);
    expect(runtime.queuedMessagesByItemId.size).toBe(0);
  });

  test("an HTTP-owned turn drains past an unrelated subscription while a WebSocket turn waits", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const options = makeOptions("conn-other");
    setActiveRuntime(listener);
    const socket = new MockSocket();
    openListenerConnection({
      runtime: listener,
      connectionId: options.connectionId,
      writer: socket as unknown as WebSocket,
      options,
    });
    markListenerConnectionInitialized(listener, options.connectionId);
    // Subscribed elsewhere: a live connection exists, but it is not a recipient
    // for this conversation's ordinary turns.
    subscribeListenerConnection(listener, options.connectionId, {
      agent_id: "agent-1",
      conversation_id: "conv-other",
    });
    expect(
      enqueueInboundUserMessage(runtime, {
        ...queuedMessage("http request"),
        noCoalesce: true,
        processOwnedTurn: true,
      }),
    ).toBe(true);
    expect(
      enqueueInboundUserMessage(runtime, queuedMessage("ws request")),
    ).toBe(true);
    const processed: IncomingMessage[] = [];

    scheduleQueuePump(
      runtime,
      getOrCreateProcessTransport(listener),
      options,
      async (turn) => {
        processed.push(turn);
      },
    );
    await waitFor(
      () => processed.length === 1,
      "the process-owned turn did not drain",
    );
    await runtime.messageQueue;

    expect(processed).toHaveLength(1);
    expect(processed[0]?.processOwnedTurn).toBe(true);
    // The following WebSocket turn still waits for its own subscriber.
    expect(runtime.queueRuntime.length).toBe(1);
    expect([...runtime.queuedMessagesByItemId.values()]).toMatchObject([
      queuedMessage("ws request"),
    ]);
  });

  test("a WebSocket-owned turn does not take the process-owned shortcut", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const options = makeOptions("conn-other");
    setActiveRuntime(listener);
    const socket = new MockSocket();
    openListenerConnection({
      runtime: listener,
      connectionId: options.connectionId,
      writer: socket as unknown as WebSocket,
      options,
    });
    markListenerConnectionInitialized(listener, options.connectionId);
    subscribeListenerConnection(listener, options.connectionId, {
      agent_id: "agent-1",
      conversation_id: "conv-other",
    });
    expect(
      enqueueInboundUserMessage(runtime, queuedMessage("ws request")),
    ).toBe(true);
    const processed: IncomingMessage[] = [];

    scheduleQueuePump(
      runtime,
      getOrCreateProcessTransport(listener),
      options,
      async (turn) => {
        processed.push(turn);
      },
    );
    await runtime.messageQueue;

    expect(processed).toEqual([]);
    expect(runtime.queueRuntime.length).toBe(1);
  });
});

describe("HTTP bridge dispatch", () => {
  test("an HTTP-shaped request completes through the queue without a subscriber", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const options = makeOptions("openai-api");
    setActiveRuntime(listener);
    const acknowledgements: Array<{
      accepted: boolean;
      disposition?: "started" | "queued";
    }> = [];
    const completed: string[] = [];

    // Same payload shape the OpenAI-compatible bridge dispatches: it owns the
    // turn's output in-process and has no relay client attached.
    dispatchInboundMessageWhenReady({
      listener,
      runtime,
      incoming: {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-1",
        noCoalesce: true,
        processOwnedTurn: true,
        excludeInteractiveTools: true,
        messages: [{ role: "user", content: "hello" }],
      },
      socket: getOrCreateProcessTransport(listener),
      options,
      processQueuedTurn: async (turn) => {
        const message = turn.messages[0];
        if (message && "content" in message) {
          completed.push(String(message.content));
        }
      },
      processIncomingMessage: async () => {
        throw new Error("HTTP requests must drain through the queue");
      },
      trackListenerError: (_errorType, error) => {
        throw error;
      },
      onInputAccepted: (result) => acknowledgements.push(result),
    });
    await waitFor(
      () => completed.length === 1,
      "the HTTP-shaped request did not complete",
    );

    expect(acknowledgements).toEqual([
      { accepted: true, disposition: "queued" },
    ]);
    expect(completed).toEqual(["hello"]);
    expect(runtime.queueRuntime.length).toBe(0);
    expect(runtime.queuedMessagesByItemId.size).toBe(0);
  });
});
