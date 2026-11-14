/**
 * Router → handler family dispatch, end to end (M1, B-08 · RV-E S3-⑥).
 *
 * The claim this file exists for is the seam the handler tests cannot see:
 * a **wire frame** goes through `createListenerMessageHandler`, through
 * `parseServerMessage`, and through the dispatch chain in `message-router.ts`
 * (not through `handle*` directly). The handler suites call `handle*`, so a
 * deleted or reordered dispatch branch there is invisible to them; the
 * ergonomics suite only proves `parseServerMessage` claims the type. Neither
 * would go red if `message-router.ts` stopped calling the family.
 *
 * The fixture is the real thing: the real router, the real `LocalBackend` over
 * a temp storage dir, the real handler modules. Only the two boundaries the
 * router is built to accept are injected — `safeSocketSend` (record the frames)
 * and `runDetachedListenerTask` (drain the handler's async task before the
 * assertions) — exactly as `startListener` injects them. No router or handler
 * module is mocked, because a mocked router would only re-test the mock.
 *
 * Every refusal case also counts what a mis-wired "read" would create: the
 * `conversations/` directory and the bytes of `messages.jsonl`. `listTopics`
 * and `markTopic` reach `ensureConversation`, so an unknown id that gets past
 * the existence gate leaves a conversation behind — the side effect is the
 * assertion, not just the response frame.
 *
 * The mutation this file is a regression for: comment out the
 * `handleTopicsProtocolCommand` / `handleContextPendingProtocolCommand` block in
 * `message-router.ts` and the matching cases below go red (no response frame at
 * all), because no other family claims those types.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import type { StartListenerOptions } from "./types";

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
const previousLocalBackendDir = process.env.LETTA_LOCAL_BACKEND_DIR;
const temporaryDirectories: string[] = [];

function tempDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

beforeEach(() => {
  // The router's runtime reads persisted per-conversation state through the
  // harness root, so the root has to move before anything is constructed.
  process.env.HARUYUKI_HOME = tempDirectory("listener-family-dispatch-home-");
});

afterEach(() => {
  __testSetBackend(null);
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  if (previousLocalBackendDir === undefined)
    delete process.env.LETTA_LOCAL_BACKEND_DIR;
  else process.env.LETTA_LOCAL_BACKEND_DIR = previousLocalBackendDir;
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface Fixture {
  backend: LocalBackend;
  storageDir: string;
  agentId: string;
}

/**
 * A real local backend on its own temp storage tree, installed as the
 * process-wide backend so the handlers' own `getBackend()` returns it.
 *
 * `memfsEnabled: false` keeps agent creation from cloning a memory repository:
 * these tests exercise the protocol seam, not memory sync.
 */
async function localFixture(): Promise<Fixture> {
  const storageDir = tempDirectory("listener-family-dispatch-store-");
  process.env.LETTA_LOCAL_BACKEND_DIR = storageDir;
  const backend = new LocalBackend({
    storageDir,
    memfsEnabled: false,
    executionMode: "deterministic",
  });
  __testSetBackend(backend);
  const agent = await backend.createAgent({ name: "Family Dispatch" });
  return { backend, storageDir, agentId: agent.id };
}

/** The directory count a read must not change; absent means zero. */
function conversationDirectoryCount(storageDir: string): number {
  try {
    return readdirSync(join(storageDir, "conversations")).length;
  } catch {
    return 0;
  }
}

/**
 * Total `messages.jsonl` bytes across the store.
 *
 * A transcript file rather than the whole conversation directory on purpose:
 * `topic_mark` writes marker metadata, and the question here is whether a
 * refused write touched the message history a client later reads.
 */
function transcriptBytes(storageDir: string): number {
  const root = join(storageDir, "conversations");
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    try {
      total += statSync(join(root, entry, "messages.jsonl")).size;
    } catch {
      // A conversation without a transcript contributes nothing.
    }
  }
  return total;
}

interface DispatchHarness {
  /** Frames the router handed to `safeSocketSend`, in order. */
  sent: Array<Record<string, unknown>>;
  /** Detached task labels in dispatch order; empty means "not claimed". */
  taskNames: string[];
  send: (frame: Record<string, unknown>) => Promise<void>;
  flush: () => Promise<void>;
}

/**
 * The real router with only its two I/O boundaries injected.
 *
 * `runDetachedListenerTask` is the production shape (`void task().catch(...)`)
 * except that the promise is retained: a rejected task is a test failure here,
 * not a swallowed log line, and the assertions are taken after it settles.
 */
function dispatchHarness(): DispatchHarness {
  const sent: Array<Record<string, unknown>> = [];
  const taskNames: string[] = [];
  const tasks: Promise<void>[] = [];
  const opts: StartListenerOptions = {
    connectionId: "conn-family-dispatch",
    wsUrl: "wss://example.test/ws",
    deviceId: "device-family-dispatch",
    connectionName: "listener-family-dispatch",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  const handler = createListenerMessageHandler({
    runtime: createRuntime(),
    socket: {} as WebSocket,
    opts,
    processQueuedTurn: async () => {},
    fileCommandSession: { handle: () => false },
    // These frames carry no `runtime`, and no test here starts a turn.
    getParsedRuntimeScope: () => null,
    replaySyncStateForRuntime: async () => {},
    getOrCreateScopedRuntime: () => {
      throw new Error("this command must not allocate a scoped runtime");
    },
    handleApprovalResponseInput: async () => false,
    handleChangeDeviceStateInput: async () => false,
    handleAbortMessageInput: async () => false,
    stampInboundUserMessageOtids: (incoming) => incoming,
    safeSocketSend: (_socket, payload) => {
      sent.push(payload as Record<string, unknown>);
      return true;
    },
    runDetachedListenerTask: (commandName, task) => {
      taskNames.push(commandName);
      tasks.push(task());
    },
    trackListenerError: (errorType, error) => {
      throw error instanceof Error
        ? error
        : new Error(`${errorType}: ${String(error)}`);
    },
  });

  const flush = async (): Promise<void> => {
    // The families here schedule exactly one task; loop so a handler that ever
    // schedules another one cannot leave an assertion running against a
    // half-finished dispatch.
    while (tasks.length > 0) {
      const pending = tasks.splice(0);
      await Promise.all(pending);
    }
  };

  return {
    sent,
    taskNames,
    send: async (frame: Record<string, unknown>) => {
      await handler(Buffer.from(JSON.stringify(frame)));
      await flush();
    },
    flush,
  };
}

function responseOf(
  harness: DispatchHarness,
  expectedType: string,
): Record<string, unknown> {
  expect(harness.sent).toHaveLength(1);
  const response = harness.sent[0];
  if (!response) throw new Error(`no ${expectedType} was sent`);
  expect(response.type).toBe(expectedType);
  return response;
}

describe("router → handler family dispatch", () => {
  test("context_pending on an unknown conversation answers not_found and creates nothing", async () => {
    const fixture = await localFixture();
    const harness = dispatchHarness();
    const directoriesBefore = conversationDirectoryCount(fixture.storageDir);

    await harness.send({
      type: "context_pending",
      request_id: "pending-unknown",
      conversation_id: "local-conv-missing",
      agent_id: fixture.agentId,
    });

    // The frame is the client-visible fact; the task label names the branch.
    const response = responseOf(harness, "context_pending_response");
    // Exactly one family claimed it, and only one detached task ran.
    expect(harness.taskNames).toHaveLength(1);
    expect(response.request_id).toBe("pending-unknown");
    expect(response.success).toBe(false);
    expect(response.report).toBeNull();
    expect(String(response.error)).toStartWith("not_found");
    expect(String(response.error)).toContain("local-conv-missing");
    // … and the refusal is a refusal, not a read that materialized the id.
    expect(conversationDirectoryCount(fixture.storageDir)).toBe(
      directoriesBefore,
    );
    expect(transcriptBytes(fixture.storageDir)).toBe(0);
  });

  test("topic_list on an unknown conversation answers not_found and creates nothing", async () => {
    const fixture = await localFixture();
    const harness = dispatchHarness();
    const directoriesBefore = conversationDirectoryCount(fixture.storageDir);

    await harness.send({
      type: "topic_list",
      request_id: "list-unknown",
      conversation_id: "local-conv-missing",
      agent_id: fixture.agentId,
    });

    const response = responseOf(harness, "topic_list_response");
    expect(harness.taskNames).toHaveLength(1);
    expect(response.request_id).toBe("list-unknown");
    expect(response.success).toBe(false);
    expect(response.conversation_id).toBe("local-conv-missing");
    // The refusal shape still carries the success keys, empty.
    expect(response.markers).toEqual([]);
    expect(response.blocks).toEqual([]);
    expect(response.context_message_count).toBe(0);
    expect(String(response.error)).toStartWith("not_found");
    expect(conversationDirectoryCount(fixture.storageDir)).toBe(
      directoriesBefore,
    );
    expect(transcriptBytes(fixture.storageDir)).toBe(0);
  });

  test("topic_mark on an unknown conversation answers not_found and leaves the transcript byte-identical", async () => {
    const fixture = await localFixture();
    // A real transcript to compare against: an unknown id must not touch it,
    // and must not create a second conversation beside it.
    const conversation = await fixture.backend.createConversation({
      agent_id: fixture.agentId,
    });
    const stream = await fixture.backend.createConversationMessageStream(
      conversation.id,
      {
        agent_id: fixture.agentId,
        messages: [{ role: "user", content: "seed the transcript" }],
      },
    );
    for await (const _chunk of stream) {
      // drain the deterministic turn
    }
    const harness = dispatchHarness();
    const directoriesBefore = conversationDirectoryCount(fixture.storageDir);
    const bytesBefore = transcriptBytes(fixture.storageDir);
    expect(bytesBefore).toBeGreaterThan(0);

    await harness.send({
      type: "topic_mark",
      request_id: "mark-unknown",
      conversation_id: "local-conv-missing",
      agent_id: fixture.agentId,
      title: "A topic that must not be written",
    });

    const response = responseOf(harness, "topic_mark_response");
    expect(harness.taskNames).toHaveLength(1);
    expect(response.request_id).toBe("mark-unknown");
    expect(response.success).toBe(false);
    expect(response.marker_id).toBeNull();
    expect(response.anchor_message_id).toBeNull();
    expect(String(response.error)).toStartWith("not_found");
    // The write path did not write: same conversation count, same transcript.
    expect(conversationDirectoryCount(fixture.storageDir)).toBe(
      directoriesBefore,
    );
    expect(transcriptBytes(fixture.storageDir)).toBe(bytesBefore);
  });

  test("an unknown frame type is claimed by no family and produces no response", async () => {
    await localFixture();
    const harness = dispatchHarness();

    await harness.send({
      type: "definitely_not_a_listener_command",
      request_id: "unknown-frame",
    });

    // `parseServerMessage` answers null, so the router logs and returns before
    // the dispatch chain: no family claims it and no frame goes back.
    expect(harness.sent).toEqual([]);
    expect(harness.taskNames).toEqual([]);
  });
});
