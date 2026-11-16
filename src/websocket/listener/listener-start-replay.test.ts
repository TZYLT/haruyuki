import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { persistInboundInput } from "./input-disposition";
import { attachOpenListenerSocket, createRuntime } from "./lifecycle";
import {
  getInputDispositionPath,
  getListenerStateDir,
} from "./listener-state-paths";
import { setActiveRuntime } from "./runtime";
import type { IncomingMessage, StartListenerOptions } from "./types";

/**
 * `docs/51-6` §3.3 on *every* listener start path.
 *
 * The ledger is written by every inbound payload, so a start path that never
 * replays it makes the file write-only: input acknowledged by a previous
 * process is simply lost. `startLocalChannelListenerWithHandle` replays; this
 * file pins the app-server websocket attach path (`attachOpenListenerSocket`),
 * which is the one the desktop clients actually reconnect to.
 *
 * The replayed conversation is `default` on purpose: it skips both the backend
 * conversation lookup and the hidden guard, so the case needs no backend stub
 * and asserts nothing but the replay wiring itself.
 */

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let homeDir = "";

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "haruyuki-start-replay-"));
  process.env.HARUYUKI_HOME = homeDir;
});

afterEach(() => {
  setActiveRuntime(null);
  if (previousHaruyukiHome === undefined) {
    delete process.env.HARUYUKI_HOME;
  } else {
    process.env.HARUYUKI_HOME = previousHaruyukiHome;
  }
  rmSync(homeDir, { recursive: true, force: true, maxRetries: 10 });
});

class MockSocket {
  readyState: number = WebSocket.OPEN;
  readonly bufferedAmount = 0;
  readonly sent: string[] = [];
  private readonly handlers = new Map<
    string,
    Array<(...args: never[]) => void>
  >();

  on(event: string, handler: (...args: never[]) => void): this {
    const existing = this.handlers.get(event) ?? [];
    existing.push(handler);
    this.handlers.set(event, existing);
    return this;
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  terminate(): void {}
}

function makeOptions(connectionId: string): StartListenerOptions {
  return {
    connectionId,
    wsUrl: "ws://app-server.test",
    deviceId: "device-start-replay",
    connectionName: "start-replay",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

function contentInput(clientMessageId: string): IncomingMessage {
  return {
    type: "message",
    agentId: "agent-start-replay",
    conversationId: "default",
    messages: [
      {
        role: "user",
        content: `replay ${clientMessageId}`,
        client_message_id: clientMessageId,
      },
    ],
  } as IncomingMessage;
}

test("the app-server attach path replays acknowledged input", async () => {
  // The entry a previous process acknowledged and never consumed.
  expect((await persistInboundInput(contentInput("cm-attach"))).ok).toBe(true);

  const runtime = createRuntime();
  setActiveRuntime(runtime);
  const options = makeOptions("conn-start-replay");

  await attachOpenListenerSocket(
    runtime,
    new MockSocket() as unknown as WebSocket,
    options,
    {
      startHeartbeat: false,
      startCronScheduler: false,
      startProcessServices: false,
    },
  );

  const scoped = getOrCreateScopedRuntime(
    runtime,
    "agent-start-replay",
    "default",
  );
  expect(scoped.queueRuntime.items.map((item) => item.clientMessageId)).toEqual(
    ["cm-attach"],
  );
});

test("a failed replay still retries on the next attach", async () => {
  // Proven red against an implementation that marks the runtime as replayed
  // before the attempt: one transient failure (a busy or unreadable ledger)
  // disabled replay for that runtime's whole life, so the acknowledged input
  // stayed on disk until the process exited.
  const runtime = createRuntime();
  setActiveRuntime(runtime);
  const options = makeOptions("conn-failing");
  // A directory in the ledger's place makes `readDocument` throw a real errno.
  mkdirSync(getListenerStateDir(), { recursive: true });
  mkdirSync(getInputDispositionPath(), { recursive: true });
  await attachOpenListenerSocket(
    runtime,
    new MockSocket() as unknown as WebSocket,
    options,
    {
      startHeartbeat: false,
      startCronScheduler: false,
      startProcessServices: false,
    },
  );

  // The obstacle clears; the next attach must pick the entry up.
  rmSync(getInputDispositionPath(), { recursive: true, force: true });
  expect((await persistInboundInput(contentInput("cm-retried"))).ok).toBe(true);
  await attachOpenListenerSocket(
    runtime,
    new MockSocket() as unknown as WebSocket,
    makeOptions("conn-retry"),
    {
      startHeartbeat: false,
      startCronScheduler: false,
      startProcessServices: false,
    },
  );

  const scoped = getOrCreateScopedRuntime(
    runtime,
    "agent-start-replay",
    "default",
  );
  expect(scoped.queueRuntime.items.map((item) => item.clientMessageId)).toEqual(
    ["cm-retried"],
  );
});

test("a second attach to the same runtime does not replay twice", async () => {
  expect((await persistInboundInput(contentInput("cm-once"))).ok).toBe(true);

  const runtime = createRuntime();
  setActiveRuntime(runtime);
  await attachOpenListenerSocket(
    runtime,
    new MockSocket() as unknown as WebSocket,
    makeOptions("conn-first"),
    {
      startHeartbeat: false,
      startCronScheduler: false,
      startProcessServices: false,
    },
  );
  await attachOpenListenerSocket(
    runtime,
    new MockSocket() as unknown as WebSocket,
    makeOptions("conn-second"),
    {
      startHeartbeat: false,
      startCronScheduler: false,
      startProcessServices: false,
    },
  );

  const scoped = getOrCreateScopedRuntime(
    runtime,
    "agent-start-replay",
    "default",
  );
  expect(scoped.queueRuntime.items).toHaveLength(1);
});
