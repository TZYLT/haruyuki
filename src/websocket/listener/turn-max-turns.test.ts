import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { createBuffers, onChunk } from "@/cli/helpers/accumulator";
import type { ApprovalRequest } from "@/cli/helpers/stream";
import { settingsManager } from "@/settings-manager";
import { TestDirectory } from "@/test-utils/test-fs";
import { isolateAmbientHaruyukiTestEnv } from "@/test-utils/test-process-env";
import type { StopReasonType } from "@/types/protocol_v2";
import {
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { setActiveRuntime } from "./runtime";
import type { ListenerTransport } from "./transport";
import { handleIncomingMessage } from "./turn";
import {
  finishTurnIfMaxTurnsReached,
  shouldStopForMaxTurns,
} from "./turn-max-turns";
import type { finishListenerTurn } from "./turn-terminal";
import type { StartListenerOptions } from "./types";

const MAX_STEPS_MESSAGE = "Maximum turns limit reached";

const shouldStopCases: Array<{
  name: string;
  stopReason: StopReasonType;
  stepCount: number;
  maxTurns: number | undefined;
  fallbackError: string | null;
  expected: boolean;
}> = [
  {
    name: "no cap configured",
    stopReason: "end_turn",
    stepCount: 9,
    maxTurns: undefined,
    fallbackError: null,
    expected: false,
  },
  {
    name: "below the cap",
    stopReason: "end_turn",
    stepCount: 2,
    maxTurns: 3,
    fallbackError: null,
    expected: false,
  },
  {
    name: "exactly at the cap",
    stopReason: "end_turn",
    stepCount: 3,
    maxTurns: 3,
    fallbackError: null,
    expected: true,
  },
  {
    name: "over the cap",
    stopReason: "end_turn",
    stepCount: 4,
    maxTurns: 3,
    fallbackError: null,
    expected: true,
  },
  {
    name: "requires_approval exactly at the cap",
    stopReason: "requires_approval",
    stepCount: 1,
    maxTurns: 1,
    fallbackError: null,
    expected: true,
  },
  {
    name: "requires_approval below the cap stays a continuation",
    stopReason: "requires_approval",
    stepCount: 1,
    maxTurns: 2,
    fallbackError: null,
    expected: false,
  },
  {
    name: "error with a fallback error keeps the real error",
    stopReason: "error",
    stepCount: 3,
    maxTurns: 3,
    fallbackError: "provider exploded",
    expected: false,
  },
  {
    name: "error without a fallback error still caps",
    stopReason: "error",
    stepCount: 3,
    maxTurns: 3,
    fallbackError: null,
    expected: true,
  },
];

describe("shouldStopForMaxTurns", () => {
  for (const scenario of shouldStopCases) {
    test(scenario.name, () => {
      expect(
        shouldStopForMaxTurns({
          stopReason: scenario.stopReason,
          stepCount: scenario.stepCount,
          maxTurns: scenario.maxTurns,
          fallbackError: scenario.fallbackError,
        }),
      ).toBe(scenario.expected);
    });
  }
});

function createOpenTransport(sentPayloads: string[] = []): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => sentPayloads.push(payload),
  };
}

function createApproval(
  toolCallId: string,
  toolName = "Read",
): ApprovalRequest {
  return {
    toolCallId,
    toolName,
    toolArgs: "{}",
  } as ApprovalRequest;
}

/** A `usage_statistics` chunk's `step_count` is what the cap is measured in. */
test("usage_statistics step_count feeds buffers.usage.stepCount", () => {
  const buffers = createBuffers();
  onChunk(buffers, {
    message_type: "usage_statistics",
    run_id: "run-usage",
    step_count: 1,
  } as never);
  expect(buffers.usage.stepCount).toBe(1);
  onChunk(buffers, {
    message_type: "usage_statistics",
    run_id: "run-usage",
    step_count: 2,
  } as never);
  expect(buffers.usage.stepCount).toBe(3);
});

describe("finishTurnIfMaxTurnsReached", () => {
  test("denies the pending approval and finishes with max_steps", () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    runtime.executionSettings = {
      allowed_tools: [],
      disallowed_tools: [],
      max_turns: 1,
      disable_memory_guard: false,
    };
    const buffers = createBuffers();
    onChunk(buffers, {
      message_type: "usage_statistics",
      run_id: "run-1",
      step_count: 1,
    } as never);
    const socket = createOpenTransport();
    const finished: Array<Parameters<typeof finishListenerTurn>[2]> = [];

    const handled = finishTurnIfMaxTurnsReached({
      runtime,
      socket,
      buffers,
      stopReason: "requires_approval",
      approvals: [createApproval("call-read")],
      fallbackError: null,
      runId: "run-1",
      agentId: "agent-1",
      conversationId: "conv-1",
      finishTurn: (options) => {
        finished.push(options);
      },
    });

    expect(handled).toBe(true);
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      stopReason: "max_steps",
      agentId: "agent-1",
      conversationId: "conv-1",
      errorNotice: {
        message: `${MAX_STEPS_MESSAGE} (1/1 steps)`,
        runId: "run-1",
      },
    });
    expect(runtime.pendingInterruptedResults).toEqual([
      {
        type: "approval",
        tool_call_id: "call-read",
        approve: false,
        reason: `${MAX_STEPS_MESSAGE} (1/1 steps)`,
      },
    ]);
  });

  test("keeps the normal turn when the cap is not reached", () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    runtime.executionSettings = {
      allowed_tools: [],
      disallowed_tools: [],
      max_turns: 3,
      disable_memory_guard: false,
    };
    const buffers = createBuffers();
    onChunk(buffers, {
      message_type: "usage_statistics",
      run_id: "run-1",
      step_count: 1,
    } as never);
    let finished = 0;

    expect(
      finishTurnIfMaxTurnsReached({
        runtime,
        socket: createOpenTransport(),
        buffers,
        stopReason: "requires_approval",
        approvals: [createApproval("call-read")],
        fallbackError: null,
        runId: "run-1",
        agentId: "agent-1",
        conversationId: "conv-1",
        finishTurn: () => {
          finished += 1;
        },
      }),
    ).toBe(false);
    expect(finished).toBe(0);
    expect(runtime.pendingInterruptedResults).toBeNull();
  });
});

describe("headless max-turns wiring", () => {
  /**
   * The headless loop keeps its `checkMaxTurns` closure inside
   * `handleHeadlessCommand`, so a behavioural test would need a full CLI
   * subprocess run against a provider. This pins the wiring instead: the cap is
   * measured through `shouldStopForMaxTurns`, and `requires_approval` is no
   * longer excluded from the post-drain check.
   */
  test("checks the cap through shouldStopForMaxTurns and includes approvals", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../../headless.ts", import.meta.url)),
      "utf-8",
    );
    expect(source).toContain("shouldStopForMaxTurns({");
    expect(source).toContain("stepCount: buffers.usage.stepCount,");
    expect(source).toContain("await checkMaxTurns(stopReason, fallbackError);");
    expect(source).not.toContain('stopReason !== "requires_approval" &&');
  });
});

function createStream(
  chunks: Array<Record<string, unknown>>,
): Stream<LettaStreamingResponse> {
  const controller = new AbortController();
  return {
    controller,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk as LettaStreamingResponse;
      }
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

function approvalRound(toolCallId: string, stepCount: number) {
  return createStream([
    {
      message_type: "approval_request_message",
      id: `message-${toolCallId}`,
      date: "2026-10-20T00:00:00Z",
      run_id: `run-${toolCallId}`,
      seq_id: 1,
      tool_call: {
        tool_call_id: toolCallId,
        name: "Read",
        arguments: JSON.stringify({ file_path: "/tmp/never-read.txt" }),
      },
    },
    {
      message_type: "stop_reason",
      run_id: `run-${toolCallId}`,
      seq_id: 2,
      stop_reason: "requires_approval",
    },
    {
      message_type: "usage_statistics",
      run_id: `run-${toolCallId}`,
      seq_id: 3,
      step_count: stepCount,
    },
  ]);
}

describe("listener turn lifecycle at the max_turns cap", () => {
  const cleanup: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) {
      await step();
    }
  });

  test("denies the approval pending at the cap and ends the turn as max_steps", async () => {
    const directory = new TestDirectory();
    const restoreEnv = isolateAmbientHaruyukiTestEnv();
    process.env.HARUYUKI_HOME = directory.path;
    process.env.HOME = directory.path;
    const backend = new LocalBackend({
      storageDir: directory.path,
      executionMode: "deterministic",
      memfsEnabled: false,
    });
    const frames: Array<Record<string, unknown>> = [];
    const socket = createOpenTransport([]);
    const send = socket.send.bind(socket);
    socket.send = (payload: string) => {
      frames.push(JSON.parse(payload));
      send(payload);
    };
    const listener = createRuntime();
    let request: ReturnType<typeof spyOn> | null = null;
    cleanup.push(async () => {
      request?.mockRestore();
      __testSetBackend(null);
      setActiveRuntime(null);
      restoreEnv();
      await settingsManager.reset();
    });

    try {
      __testSetBackend(backend);
      await settingsManager.reset();
      await settingsManager.initialize();
      const agent = await backend.createAgent({
        name: "max turns approval",
        model: "anthropic/claude-sonnet-4-6",
      } as never);
      const conversation = await backend.createConversation({
        agent_id: agent.id,
      } as never);
      const runtime = getOrCreateScopedRuntime(
        listener,
        agent.id,
        conversation.id,
      );
      runtime.executionSettings = {
        allowed_tools: [],
        disallowed_tools: [],
        max_turns: 2,
        disable_memory_guard: false,
      };
      setActiveRuntime(listener);

      const options: StartListenerOptions = {
        connectionId: "max-turns-test",
        wsUrl: "ws://test",
        deviceId: "test",
        connectionName: "Test",
        onConnected: () => {},
        onDisconnected: () => {},
        onError: () => {},
      };
      openListenerConnection({
        runtime: listener,
        connectionId: options.connectionId,
        writer: socket,
        options,
      }).initialized = true;
      subscribeListenerConnection(listener, options.connectionId, {
        agent_id: agent.id,
        conversation_id: conversation.id,
      });

      // Two rounds that each report one step: the second one reaches the cap
      // while stopped for approval, so its pending tool call is denied instead
      // of continued.
      const requestBodies: unknown[] = [];
      request = spyOn(backend, "createConversationMessageStream");
      request
        .mockImplementationOnce(async () => approvalRound("call-first", 1))
        .mockImplementationOnce(async () => approvalRound("call-second", 1))
        .mockImplementationOnce(
          async (
            _conversationId: string,
            body: Parameters<
              LocalBackend["createConversationMessageStream"]
            >[1],
          ) => {
            requestBodies.push(body);
            return createStream([
              {
                message_type: "stop_reason",
                run_id: "run-next",
                seq_id: 1,
                stop_reason: "end_turn",
              },
            ]);
          },
        );

      await handleIncomingMessage(
        {
          type: "message",
          agentId: agent.id,
          conversationId: conversation.id,
          messages: [{ role: "user", content: "read the file" }],
        },
        socket,
        runtime,
      );

      // Both rounds ran; the capped step never started a third request.
      expect(request).toHaveBeenCalledTimes(2);
      expect(frames).toContainEqual(
        expect.objectContaining({
          type: "turn_finished",
          stop_reason: "max_steps",
        }),
      );
      expect(frames).not.toContainEqual(
        expect.objectContaining({
          type: "turn_finished",
          stop_reason: "cancelled",
        }),
      );
      // The pending approval is denied ahead of the next request so the server
      // is not left waiting on it.
      expect(runtime.pendingInterruptedResults).toEqual([
        expect.objectContaining({
          type: "approval",
          tool_call_id: "call-second",
          approve: false,
          reason: expect.stringContaining(MAX_STEPS_MESSAGE),
        }),
      ]);
      expect(runtime.turnLifecycle.kind).toBe("idle");

      // The queued denial is actually sent with the next request, so the
      // backend never waits on the dropped approval.
      await handleIncomingMessage(
        {
          type: "message",
          agentId: agent.id,
          conversationId: conversation.id,
          messages: [{ role: "user", content: "carry on" }],
        },
        socket,
        runtime,
      );
      expect(requestBodies).toHaveLength(1);
      const nextRequestBody = JSON.stringify(requestBodies[0]);
      expect(nextRequestBody).toContain('"type":"approval"');
      expect(nextRequestBody).toContain('"tool_call_id":"call-second"');
      expect(nextRequestBody).toContain('"approve":false');
      expect(nextRequestBody).toContain(MAX_STEPS_MESSAGE);
      expect(runtime.pendingInterruptedResults).toBeNull();
    } finally {
      // afterEach performs the shared cleanup.
    }
  }, 30_000);
});
