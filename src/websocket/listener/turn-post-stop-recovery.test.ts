import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { settingsManager } from "@/settings-manager";
import { TestDirectory } from "@/test-utils/test-fs";
import { isolateAmbientHaruyukiTestEnv } from "@/test-utils/test-process-env";
import {
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { setActiveRuntime } from "./runtime";
import type { ListenerTransport } from "./transport";
import { handleIncomingMessage } from "./turn";
import type { StartListenerOptions } from "./types";

// Post-stop approval recovery re-reads the backend after a desync error and then
// retries the turn with the calls it could not resolve denied. A swallowed read
// answers "nothing is pending", so the retry used to go out with every
// unresolved denial silently dropped; the read failure must end the turn
// instead, which is why `turn.ts` now passes `throwOnReadError`.

const DESYNC_DETAIL = "invalid tool call ids";

function createOpenTransport(sentPayloads: string[] = []): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => sentPayloads.push(payload),
  };
}

function createStream(
  chunks: Array<Record<string, unknown>>,
): Stream<LettaStreamingResponse> {
  return {
    controller: new AbortController(),
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk as LettaStreamingResponse;
      }
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

/** A turn that stops with an approval/tool-call desync, which triggers recovery. */
function desyncRound(): Stream<LettaStreamingResponse> {
  return createStream([
    {
      message_type: "error_message",
      run_id: "run-desync",
      seq_id: 1,
      error_type: "invalid_tool_call_ids",
      message: DESYNC_DETAIL,
    },
    {
      message_type: "stop_reason",
      run_id: "run-desync",
      seq_id: 2,
      stop_reason: "error",
    },
  ]);
}

describe("post-stop approval recovery read failures", () => {
  const cleanup: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) {
      await step();
    }
  });

  /**
   * Drive one real turn through `handleIncomingMessage` against a local backend
   * whose resume read fails, so the recovery branch is reached for real instead
   * of being simulated.
   */
  async function runTurnWithFailedResumeRead(): Promise<{
    frames: Array<Record<string, unknown>>;
    requests: number;
  }> {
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
    // Turn setup reads the conversation for tool context; only the recovery
    // re-read is made to fail, because that is the one `turn.ts` swallowed.
    let recoveryReadArmed = false;
    const originalRetrieve = backend.retrieveConversation.bind(backend);
    const resumeRead = spyOn(backend, "retrieveConversation");
    cleanup.push(async () => {
      request?.mockRestore();
      resumeRead.mockRestore();
      __testSetBackend(null);
      setActiveRuntime(null);
      restoreEnv();
      await settingsManager.reset();
    });

    __testSetBackend(backend);
    await settingsManager.reset();
    await settingsManager.initialize();
    const agent = await backend.createAgent({
      name: "post stop recovery",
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
      max_turns: 8,
      disable_memory_guard: false,
    };
    setActiveRuntime(listener);

    const options: StartListenerOptions = {
      connectionId: "post-stop-recovery-test",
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

    request = spyOn(backend, "createConversationMessageStream");
    request.mockImplementation(async () => {
      recoveryReadArmed = true;
      return desyncRound();
    });
    // Turn setup reads the conversation too, so the failure is armed only once
    // the first request is in flight: that call is the recovery re-read, the one
    // `turn.ts` used to swallow into an empty pending set.
    resumeRead.mockImplementation((async (
      ...callArgs: Parameters<LocalBackend["retrieveConversation"]>
    ) => {
      if (!recoveryReadArmed) {
        return originalRetrieve.apply(backend, callArgs);
      }
      throw new Error("resume read unavailable");
    }) as never);

    await handleIncomingMessage(
      {
        type: "message",
        agentId: agent.id,
        conversationId: conversation.id,
        messages: [{ role: "user", content: "please continue" }],
      },
      socket,
      runtime,
    );

    return { frames, requests: request.mock.calls.length };
  }

  test("a failed recovery read ends the turn instead of retrying blind", async () => {
    const { frames, requests } = await runTurnWithFailedResumeRead();

    // The swallowed read answered "nothing is pending", so recovery believed the
    // desync was resolved and bought another request every time. One request is
    // the whole round; more than that means the blind retry went out.
    expect(requests).toBe(1);

    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "turn_finished",
        stop_reason: "error",
      }),
    );
    // The failure that ends the turn is the read itself, not a generic retry
    // error: the retry must not be sent on a read we could not trust.
    expect(JSON.stringify(frames)).toContain("resume read unavailable");
  }, 30_000);
});
