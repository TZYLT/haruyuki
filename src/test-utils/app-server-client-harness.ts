import { expect } from "bun:test";
import {
  type AppServerClient,
  type AppServerSocketLike,
  type AppServerSocketOptions,
  createAppServerClient,
} from "@/app-server-client";

/**
 * Shared fake transport for the `AppServerClient` family-wrapper tests.
 *
 * Two suites use it: the core family table (`app-server-client-families.test`)
 * and the maintenance families added later. Keeping it here lets either file
 * grow a table without pushing the other past the source-size ceiling.
 *
 * The fake implements only what the client touches (`send`,
 * `addEventListener`/`removeEventListener`, `readyState`, `close`) and records
 * every frame, so a wrapper test can prove both the discriminant and the
 * payload the helper forwarded.
 */

type Listener = (event: unknown) => void;

export class FakeSocket implements AppServerSocketLike {
  static instances: FakeSocket[] = [];

  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(
    readonly url: string,
    readonly options?: AppServerSocketOptions,
  ) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit("close", {});
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  receive(message: unknown): void {
    this.emit("message", { data: JSON.stringify(message) });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

/** One client whose constructor just registered a socket, plus that socket. */
export function createFakeClient(): {
  client: AppServerClient;
  socket: FakeSocket;
} {
  const client = createAppServerClient({
    url: "http://127.0.0.1:4500",
    WebSocket: FakeSocket,
    requestTimeoutMs: 50,
  });
  // The table-driven cases build one client per iteration, so take the socket
  // the constructor just registered rather than the first one in the file.
  const socket = FakeSocket.instances[FakeSocket.instances.length - 1];
  if (!socket) throw new Error("expected one socket");
  return { client, socket };
}

export function sentCommand(
  socket: FakeSocket,
  index = 0,
): Record<string, unknown> {
  return JSON.parse(socket.sent[index] ?? "{}") as Record<string, unknown>;
}

/** The runtime scope the family cases send; there is nothing provider-bound in it. */
export const FAMILY_RUNTIME = {
  agent_id: "agent-1",
  conversation_id: "conv-1",
};

export type FamilyCase = {
  name: string;
  expectedType: string;
  responseType: string;
  /** Payload fields the wrapper must forward verbatim onto the wire. */
  body?: Record<string, unknown>;
  invoke: (client: AppServerClient) => Promise<unknown>;
};

/**
 * Drive one wrapper: assert the frame it sent, answer with a matching
 * correlation id, and assert the promise resolved with exactly that response.
 */
export async function expectFamilyCorrelation(
  cases: FamilyCase[],
): Promise<void> {
  for (const testCase of cases) {
    const { client, socket } = createFakeClient();
    const pending = testCase.invoke(client);
    const sent = sentCommand(socket);
    expect(sent.type, testCase.name).toBe(testCase.expectedType);
    expect(typeof sent.request_id, testCase.name).toBe("string");
    // The discriminant alone does not prove the wrapper carried the payload:
    // a helper that forgot the spread would still send a valid-looking frame.
    if (testCase.body) {
      expect(sent, testCase.name).toMatchObject(testCase.body);
    }

    const response = {
      type: testCase.responseType,
      request_id: sent.request_id,
      success: true,
    };
    socket.receive(response);
    expect(await pending, testCase.name).toEqual(response);
    client.close();
  }
}
