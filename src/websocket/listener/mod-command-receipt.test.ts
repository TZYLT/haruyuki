/**
 * Request-correlated receipts for mod-registered `execute_command` ids.
 *
 * `slash_command_end` is a transcript frame: it carries no request identity,
 * addresses the scope's subscribers, and cannot distinguish two callers. The
 * GUI therefore keys a command's outcome on `execute_command_response`, whose
 * `request_id` echoes the inbound request and which is written to the asking
 * socket only. These tests pin one response per outcome for the mod dispatch
 * entry, the only entry that used to answer on the transcript channel alone.
 *
 * Every test asserts "exactly one" rather than "at least one": a second
 * response for the same request is as wrong as none, because the caller cannot
 * tell which one belongs to it.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import WebSocket from "ws";
import { __testSetBackend } from "@/backend";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import type { ModCommand } from "@/mods/types";
import type { ControlRequest } from "@/types/protocol_v2";
import { __listenClientTestUtils } from "./client";
import { handleExecuteCommand } from "./commands";
import * as turnModule from "./turn";
import type {
  ConversationRuntime,
  ListenerRuntime,
  PendingApprovalResolver,
} from "./types";

const AGENT = "agent-mod-receipt";
const CONVERSATION = "conv-mod-receipt";
const WORKTREE = "/tmp/mod-receipt-worktree";

type ModCommandMap = Record<string, ModCommand>;

class MockSocket {
  readyState: number;
  sentPayloads: string[] = [];

  constructor(readyState: number = WebSocket.OPEN) {
    this.readyState = readyState;
  }

  send(data: string): void {
    this.sentPayloads.push(data);
  }
}

function modCommand(
  id: string,
  run: ModCommand["run"],
  overrides: Partial<ModCommand> = {},
): ModCommand {
  return {
    id,
    description: `Test command ${id}`,
    order: 0,
    path: `/mods/${id}.ts`,
    runWhenBusy: false,
    showInTranscript: true,
    run,
    ...overrides,
  };
}

function fakeAdapter(
  commands: ModCommandMap,
): NonNullable<ListenerRuntime["modAdapter"]> {
  return {
    getSnapshot: () => ({ registry: { commands } }),
  } as unknown as NonNullable<ListenerRuntime["modAdapter"]>;
}

function createHarness(
  globalCommands: ModCommandMap,
  agentCommands: ModCommandMap = {},
): {
  listener: ListenerRuntime;
  runtime: ConversationRuntime;
  socket: MockSocket;
} {
  __testSetBackend(
    new FakeHeadlessBackend(
      AGENT,
      undefined,
      {},
      {
        modelHandle: "anthropic/claude-sonnet-4-6",
      },
    ),
  );
  const listener = __listenClientTestUtils.createListenerRuntime();
  listener.modAdapter = fakeAdapter(globalCommands);
  // Pre-seeding the agent adapter keeps `ensureListenerAgentModAdapter` from
  // reaching for this machine's MemFS when the dispatch path runs.
  listener.agentModAdapters = new Map([[AGENT, fakeAdapter(agentCommands)]]);
  listener.agentModAdapterLoads = new Map();
  const runtime = __listenClientTestUtils.getOrCreateConversationRuntime(
    listener,
    AGENT,
    CONVERSATION,
  );
  return { listener, runtime, socket: new MockSocket() };
}

function executeCommand(
  commandId: string,
  requestId: string,
  socket: MockSocket,
  runtime: ConversationRuntime,
  options: { args?: string; connectionId?: string } = {},
): Promise<void> {
  return handleExecuteCommand(
    {
      type: "execute_command",
      command_id: commandId,
      ...(options.args === undefined ? {} : { args: options.args }),
      request_id: requestId,
      runtime: {
        agent_id: runtime.agentId ?? AGENT,
        conversation_id: runtime.conversationId,
      },
    },
    socket as unknown as WebSocket,
    runtime,
    { connectionId: options.connectionId ?? "conn-test" },
  );
}

function frames(socket: MockSocket): Array<Record<string, unknown>> {
  return socket.sentPayloads.map(
    (payload) => JSON.parse(payload) as Record<string, unknown>,
  );
}

function responses(socket: MockSocket): Array<Record<string, unknown>> {
  return frames(socket).filter(
    (frame) => frame.type === "execute_command_response",
  );
}

function slashEnds(socket: MockSocket): Array<Record<string, unknown>> {
  return frames(socket)
    .filter((frame) => frame.type === "stream_delta")
    .map((frame) => frame.delta as Record<string, unknown>)
    .filter((delta) => delta?.message_type === "slash_command_end");
}

function singleResponse(socket: MockSocket): Record<string, unknown> {
  const received = responses(socket);
  expect(received).toHaveLength(1);
  return received[0] as Record<string, unknown>;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeControlRequest(requestId: string): ControlRequest {
  return {
    type: "control_request",
    request_id: requestId,
    request: {
      subtype: "can_use_tool",
      tool_name: "Write",
      input: {},
      tool_call_id: "call-receipt-1",
      permission_suggestions: [],
      blocked_path: null,
    },
  };
}

function addPendingApproval(
  runtime: ConversationRuntime,
  requestId: string,
): void {
  const pending: PendingApprovalResolver = {
    requestId,
    connectionIds: new Set(["conn-test"]),
    resolve: () => {},
    reject: () => {},
    controlRequest: makeControlRequest(requestId),
  };
  runtime.pendingApprovalResolvers.set(`conn-test:${requestId}`, pending);
}

afterEach(() => {
  mock.restore();
  __testSetBackend(null);
});

describe("mod command receipts", () => {
  test("output answers once with the caller's request id", async () => {
    const { runtime, socket } = createHarness({
      out: modCommand("out", (ctx) => ({
        type: "output",
        output: `out:${ctx.args}`,
      })),
    });

    await executeCommand("out", "req-out", socket, runtime, { args: "alpha" });

    expect(singleResponse(socket)).toMatchObject({
      type: "execute_command_response",
      request_id: "req-out",
      success: true,
      output: "out:alpha",
    });
    expect(slashEnds(socket)).toHaveLength(1);
    expect(slashEnds(socket)[0]).toMatchObject({
      command_id: "out",
      output: "out:alpha",
      success: true,
    });
  });

  test("a mod output result keeps its own success flag", async () => {
    const { runtime, socket } = createHarness({
      fail: modCommand("fail", () => ({
        type: "output",
        output: "not allowed here",
        success: false,
      })),
    });

    await executeCommand("fail", "req-fail", socket, runtime);

    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-fail",
      success: false,
      output: "not allowed here",
    });
    expect(slashEnds(socket)[0]).toMatchObject({
      output: "not allowed here",
      success: false,
    });
  });

  test("handled closes silently on both channels", async () => {
    const { runtime, socket } = createHarness({
      quiet: modCommand("quiet", () => ({ type: "handled" })),
    });

    await executeCommand("quiet", "req-quiet", socket, runtime);

    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-quiet",
      success: true,
      output: "",
    });
    expect(slashEnds(socket)[0]).toMatchObject({ output: "", success: true });
  });

  test("an accepted prompt answers once after turn admission", async () => {
    const turn = spyOn(turnModule, "handleIncomingMessage").mockImplementation(
      async (message) => message.onTurnAdmitted?.(),
    );
    const { runtime, socket } = createHarness({
      ask: modCommand("ask", () => ({
        type: "prompt",
        content: "do the thing",
      })),
    });

    await executeCommand("ask", "req-ask", socket, runtime);

    expect(turn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(turn.mock.calls[0]?.[0])).toContain("do the thing");
    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-ask",
      success: true,
      output: "Running /ask...",
    });
    expect(slashEnds(socket)).toHaveLength(1);
    expect(slashEnds(socket)[0]).toMatchObject({
      output: "Running /ask...",
      success: true,
    });
  });

  test("a hidden prompt is refused without injecting a turn", async () => {
    const turn = spyOn(turnModule, "handleIncomingMessage").mockResolvedValue();
    const { runtime, socket } = createHarness({
      hidden: modCommand("hidden", () => ({ type: "prompt", content: "x" }), {
        showInTranscript: false,
      }),
    });

    await executeCommand("hidden", "req-hidden", socket, runtime);

    expect(turn).not.toHaveBeenCalled();
    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-hidden",
      success: false,
    });
    expect(String(singleResponse(socket).output)).toContain("showInTranscript");
    expect(slashEnds(socket)).toHaveLength(1);
  });

  test("a prompt without an agent is refused", async () => {
    const turn = spyOn(turnModule, "handleIncomingMessage").mockResolvedValue();
    const { runtime, socket } = createHarness({
      ask: modCommand("ask", () => ({ type: "prompt", content: "x" })),
    });
    runtime.agentId = null;

    await executeCommand("ask", "req-no-agent", socket, runtime);

    expect(turn).not.toHaveBeenCalled();
    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-no-agent",
      success: false,
      output: "No agent available to run /ask.",
    });
  });

  test("a prompt re-checks the busy conversation and refuses it", async () => {
    const turn = spyOn(turnModule, "handleIncomingMessage").mockResolvedValue();
    const { runtime, socket } = createHarness({
      ask: modCommand("ask", () => ({ type: "prompt", content: "x" })),
    });
    runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: WORKTREE,
    });

    await executeCommand("ask", "req-busy", socket, runtime);

    expect(turn).not.toHaveBeenCalled();
    const response = singleResponse(socket);
    expect(response.request_id).toBe("req-busy");
    expect(response.success).toBe(false);
    expect(String(response.output)).toContain("no turn was started");
    expect(turn.mock.calls).toHaveLength(0);
    expect(slashEnds(socket)).toHaveLength(1);
    expect(slashEnds(socket)[0]?.success).toBe(false);
    expect(runtime.turnLifecycle.snapshot().kind).toBe("active");
  });

  test("a prompt re-checks a pending approval and refuses it", async () => {
    const turn = spyOn(turnModule, "handleIncomingMessage").mockResolvedValue();
    const { runtime, socket } = createHarness({
      ask: modCommand("ask", () => ({ type: "prompt", content: "x" })),
    });
    addPendingApproval(runtime, "approval-1");

    await executeCommand("ask", "req-approval", socket, runtime);

    expect(turn).not.toHaveBeenCalled();
    const response = singleResponse(socket);
    expect(response.request_id).toBe("req-approval");
    expect(response.success).toBe(false);
    expect(String(response.output)).toContain("approval");
    expect(slashEnds(socket)).toHaveLength(1);
  });

  test("a rejected admitted turn does not answer the request twice", async () => {
    spyOn(turnModule, "handleIncomingMessage").mockImplementation(
      async (message) => {
        message.onTurnAdmitted?.();
        throw new Error("turn exploded");
      },
    );
    const { runtime, socket } = createHarness({
      ask: modCommand("ask", () => ({ type: "prompt", content: "x" })),
    });

    await expect(
      executeCommand("ask", "req-rejected", socket, runtime),
    ).resolves.toBeUndefined();

    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-rejected",
      success: true,
      output: "Running /ask...",
    });
  });

  test("a turn that fails before admission answers with a refusal", async () => {
    spyOn(turnModule, "handleIncomingMessage").mockRejectedValue(
      new Error("turn lease unavailable"),
    );
    const { runtime, socket } = createHarness({
      ask: modCommand("ask", () => ({ type: "prompt", content: "x" })),
    });

    await executeCommand("ask", "req-not-admitted", socket, runtime);

    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-not-admitted",
      success: false,
      output: "Failed: turn lease unavailable",
    });
    expect(slashEnds(socket)).toHaveLength(1);
    expect(slashEnds(socket)[0]?.success).toBe(false);
  });

  test("a mod handler that throws answers once with the failure", async () => {
    const { runtime, socket } = createHarness({
      boom: modCommand("boom", () => {
        throw new Error("boom");
      }),
    });

    await executeCommand("boom", "req-boom", socket, runtime);

    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-boom",
      success: false,
      output: "Failed: boom",
    });
    expect(slashEnds(socket)).toHaveLength(1);
    expect(slashEnds(socket)[0]?.success).toBe(false);
  });

  test("an unregistered id still answers exactly once", async () => {
    const { runtime, socket } = createHarness({});

    await executeCommand("missing", "req-missing", socket, runtime);

    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-missing",
      success: false,
      output: "Unknown command: missing",
    });
    expect(slashEnds(socket)).toHaveLength(1);
  });

  test("two connections running the same command name each get their receipt", async () => {
    const { runtime } = createHarness({
      slow: modCommand("slow", async (ctx) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { type: "output", output: `slow:${ctx.args}` };
      }),
    });
    const socketA = new MockSocket();
    const socketB = new MockSocket();

    await Promise.all([
      executeCommand("slow", "req-A", socketA, runtime, {
        args: "from-A",
        connectionId: "conn-A",
      }),
      executeCommand("slow", "req-B", socketB, runtime, {
        args: "from-B",
        connectionId: "conn-B",
      }),
    ]);

    expect(singleResponse(socketA)).toMatchObject({
      request_id: "req-A",
      output: "slow:from-A",
    });
    expect(singleResponse(socketB)).toMatchObject({
      request_id: "req-B",
      output: "slow:from-B",
    });
  });

  test("conversation scope selects each runtime's own result", async () => {
    const { listener, runtime: runtimeA } = createHarness({
      where: modCommand("where", (ctx) => ({
        type: "output",
        output: `conversation:${ctx.conversation.id}`,
      })),
    });
    const runtimeB = __listenClientTestUtils.getOrCreateConversationRuntime(
      listener,
      AGENT,
      "conv-mod-receipt-b",
    );
    const socketA = new MockSocket();
    const socketB = new MockSocket();

    await Promise.all([
      executeCommand("where", "req-conv-a", socketA, runtimeA),
      executeCommand("where", "req-conv-b", socketB, runtimeB),
    ]);

    expect(singleResponse(socketA)).toMatchObject({
      request_id: "req-conv-a",
      output: `conversation:${CONVERSATION}`,
    });
    expect(singleResponse(socketB)).toMatchObject({
      request_id: "req-conv-b",
      output: "conversation:conv-mod-receipt-b",
    });
  });

  test("agent-scoped registration wins over the global one, once", async () => {
    const { runtime, socket } = createHarness(
      {
        shadow: modCommand("shadow", () => ({
          type: "output",
          output: "global",
        })),
      },
      {
        shadow: modCommand("shadow", () => ({
          type: "output",
          output: "agent",
        })),
      },
    );

    await executeCommand("shadow", "req-shadow", socket, runtime);

    expect(singleResponse(socket)).toMatchObject({
      request_id: "req-shadow",
      success: true,
      output: "agent",
    });
  });

  test("a receipt for a closed origin is dropped, not replayed", async () => {
    const started = deferred();
    const gate = deferred();
    const { runtime } = createHarness({
      slow: modCommand("slow", async () => {
        started.resolve();
        await gate.promise;
        return { type: "output", output: "late" };
      }),
    });
    const origin = new MockSocket();
    const reconnected = new MockSocket();

    const sending = executeCommand("slow", "req-late", origin, runtime);
    await started.promise;
    // The origin goes away before the handler finishes; a new connection for
    // the same conversation appears in its place.
    origin.readyState = WebSocket.CLOSED;
    // The command did start on the origin; only its receipt races the close.
    expect(JSON.stringify(frames(origin))).toContain("slash_command_start");
    gate.resolve();
    await sending;

    expect(responses(origin)).toHaveLength(0);
    expect(responses(reconnected)).toHaveLength(0);
    // The server does not replay the late receipt when the client reconnects.
    await executeCommand("slow", "req-after-reconnect", reconnected, runtime);
    expect(singleResponse(reconnected)).toMatchObject({
      request_id: "req-after-reconnect",
    });
    expect(responses(reconnected)).toHaveLength(1);
  });
});
