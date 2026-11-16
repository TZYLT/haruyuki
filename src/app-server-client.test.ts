import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  type AppServerSocketLike,
  type AppServerSocketOptions,
  createAppServerClient,
  isAppServerInfoResponseMessage,
  resolveAppServerChannelUrl,
} from "./app-server-client";
import { waitForSocketOpen } from "./app-server-client-shared";
import type { DreamStatusResponseMessage } from "./types/app-server-protocol";

type Listener = (...args: unknown[]) => void;

class FakeSocket implements AppServerSocketLike {
  static instances: FakeSocket[] = [];

  readyState = 0;
  readonly sent: string[] = [];
  aborted = false;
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

  on(type: string, listener: Listener): void {
    this.addEventListener(type, listener);
  }

  off(type: string, listener: Listener): void {
    this.removeEventListener(type, listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  receive(message: unknown): void {
    this.emit("message", { data: JSON.stringify(message) });
  }

  rejectUpgrade(statusCode: number, body: string): void {
    const response = Object.assign(new EventEmitter(), { statusCode });
    this.emit(
      "unexpected-response",
      {
        abort: () => {
          this.aborted = true;
        },
      },
      response,
    );
    response.emit("data", Buffer.from(body));
    response.emit("end");
  }

  emit(type: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(...args);
    }
  }
}

function createFakeClient() {
  const client = createAppServerClient({
    url: "http://127.0.0.1:4500",
    WebSocket: FakeSocket,
    requestTimeoutMs: 25,
  });
  const [socket] = FakeSocket.instances;
  if (!socket) throw new Error("expected one socket");
  return { client, control: socket, stream: socket };
}

describe("app-server client", () => {
  afterEach(() => {
    FakeSocket.instances = [];
  });

  test("launches a subagent and correlates success and failure responses", async () => {
    const { client, control } = createFakeClient();
    const opened = client.connect();
    control.open();
    await opened;
    const command = {
      runtime: { agent_id: "parent", conversation_id: "parent-conv" },
      args: {
        subagent_type: "custom",
        conversation_id: "child-conv",
        client_message_id: "assignment:1",
        prompt: "work",
        description: "Worker",
      },
    };
    const pending = client.launchSubagent(command);
    const sent = JSON.parse(control.sent[0] ?? "{}");
    expect(sent).toMatchObject({ ...command, type: "launch_subagent" });
    control.receive({
      type: "launch_subagent_response",
      request_id: "other",
      success: false,
      error: "wrong request",
    });
    const success = {
      type: "launch_subagent_response",
      request_id: sent.request_id,
      success: true,
      task_id: "task-1",
      agent_id: "child",
      conversation_id: "child-conv",
      output_file: "out",
    } as const;
    control.receive(success);
    expect(await pending).toEqual(success);
    const failed = client.launchSubagent({ ...command, request_id: "second" });
    const failure = {
      type: "launch_subagent_response",
      request_id: "second",
      success: false,
      error: "Unknown conversation",
    } as const;
    control.receive(failure);
    expect(await failed).toEqual(failure);
    client.close();
  });

  test("stops a Monitor and waits for the matching scoped reply", async () => {
    const { client, control } = createFakeClient();
    const opened = client.connect();
    control.open();
    await opened;
    const runtime = { agent_id: "agent-a", conversation_id: "conv-a" };
    const pending = client.stopMonitor({ runtime, process_id: "monitor-a" });
    const sent = JSON.parse(control.sent[0] ?? "{}");
    expect(sent).toEqual({
      type: "monitor_stop",
      request_id: "monitor-stop-1",
      runtime,
      process_id: "monitor-a",
    });
    const response = {
      type: "monitor_stop_response" as const,
      request_id: sent.request_id,
      runtime,
      process_id: "monitor-a",
      success: true,
      stopped: true,
    };
    control.receive({
      ...response,
      runtime: { ...runtime, conversation_id: "other" },
    });
    control.receive(response);
    expect(await pending).toEqual(response);
    client.close();
  });

  test("resolves historical channel names to the same websocket URL", () => {
    expect(resolveAppServerChannelUrl("http://127.0.0.1:4500", "control")).toBe(
      "ws://127.0.0.1:4500/ws",
    );
    expect(
      resolveAppServerChannelUrl(
        "wss://example.test/ws?channel=control&token=abc",
        "stream",
      ),
    ).toBe("wss://example.test/ws?token=abc");
  });

  test("passes capability token as websocket authorization header", () => {
    createAppServerClient({
      url: "http://127.0.0.1:4500",
      authToken: " super-secret-token\n",
      WebSocket: FakeSocket,
    });
    const [socket] = FakeSocket.instances;
    expect(socket?.options).toEqual({
      headers: { Authorization: "Bearer super-secret-token" },
    });
    expect(FakeSocket.instances).toHaveLength(1);

    expect(() =>
      createAppServerClient({
        url: "http://127.0.0.1:4500",
        authToken: " \n",
        WebSocket: FakeSocket,
      }),
    ).toThrow(/auth token must not be empty/);
  });

  test("requests App Server capabilities before starting a runtime", async () => {
    const { client, control } = createFakeClient();
    const opened = client.connect();
    control.open();
    await opened;

    const responsePromise = client.info();
    expect(JSON.parse(control.sent[0] ?? "{}")).toEqual({
      type: "app_server_info",
      request_id: "app-server-info-1",
    });

    control.receive({
      type: "app_server_info_response",
      request_id: "app-server-info-1",
      success: true,
      backend: "local",
      letta_code_version: "0.29.1",
      protocol_version: 1,
      capabilities: {
        agent_management: true,
        conversation_management: true,
        memory_management: true,
        runtime_start: true,
        runtime_external_tools_update: true,
        split_channels: false,
      },
    });

    await expect(responsePromise).resolves.toMatchObject({
      backend: "local",
      protocol_version: 1,
    });
  });

  test("validates the complete App Server capability response", () => {
    const response = {
      type: "app_server_info_response",
      request_id: "info-1",
      success: true,
      backend: "local",
      letta_code_version: "0.29.2",
      protocol_version: 2,
      capabilities: {
        agent_management: true,
        conversation_management: true,
        memory_management: true,
        runtime_start: true,
        split_channels: false,
      },
    };

    expect(isAppServerInfoResponseMessage(response)).toBe(true);
    expect(
      isAppServerInfoResponseMessage({
        ...response,
        capabilities: {
          agent_management: true,
          conversation_management: true,
          memory_management: true,
          runtime_start: true,
          split_channels: false,
        },
      }),
    ).toBe(true);
    expect(
      isAppServerInfoResponseMessage({
        ...response,
        capabilities: {
          ...response.capabilities,
          split_channels: "yes",
        },
      }),
    ).toBe(false);
    expect(
      isAppServerInfoResponseMessage({
        ...response,
        protocol_version: "2",
      }),
    ).toBe(false);
  });

  test("connects one socket and resolves request_id responses", async () => {
    const { client, control, stream } = createFakeClient();
    const opened = client.connect();
    control.open();
    await opened;

    const seen: string[] = [];
    client.onMessage((message, channel) => {
      seen.push(`${channel}:${message.type}`);
    });

    const responsePromise = client.runtimeStart({
      create_agent: { body: { name: "SDK test" } },
      create_conversation: { body: {} },
    });

    expect(JSON.parse(control.sent[0] ?? "{}")).toMatchObject({
      type: "runtime_start",
      request_id: "runtime-start-1",
      create_agent: { body: { name: "SDK test" } },
    });

    control.receive({
      type: "runtime_start_response",
      request_id: "runtime-start-1",
      success: true,
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      agent: { id: "agent-1" },
      conversation: { id: "conv-1" },
      created: { agent: true, conversation: true },
    });

    const response = await responsePromise;
    expect(response.runtime).toEqual({
      agent_id: "agent-1",
      conversation_id: "conv-1",
    });

    stream.receive({
      type: "update_loop_status",
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      event_seq: 1,
      emitted_at: "2026-06-11T00:00:00.000Z",
      idempotency_key: "evt-1",
      loop_status: { status: "WAITING_ON_INPUT", active_run_ids: [] },
    });
    expect(seen).toEqual([
      "control:runtime_start_response",
      "control:update_loop_status",
    ]);
  });

  test("notifies once when the websocket disconnects unexpectedly", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const disconnects: string[] = [];
    client.onDisconnect(({ channel }) => disconnects.push(channel));

    control.close();
    expect(disconnects).toEqual(["control"]);
  });

  test("does not report explicit client shutdown as a disconnect", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const disconnects: string[] = [];
    client.onDisconnect(({ channel }) => disconnects.push(channel));

    client.close();

    expect(disconnects).toEqual([]);
  });

  test("reports the rejection body when the upgrade is refused", async () => {
    const { client, control } = createFakeClient();
    const connecting = client.connect();
    control.rejectUpgrade(403, '{"error":"Forbidden"}');

    await expect(connecting).rejects.toThrow(
      'App-server WebSocket failed to open: HTTP 403: {"error":"Forbidden"}',
    );
    expect(control.aborted).toBe(true);
    expect(control.listenerCount("open")).toBe(0);
    expect(control.listenerCount("error")).toBe(0);
    expect(control.listenerCount("unexpected-response")).toBe(0);
    client.close();
  });

  test("clears every wait-for-open listener after a rejected upgrade", async () => {
    const socket = new FakeSocket("ws://127.0.0.1:4500/ws");
    const opening = waitForSocketOpen(socket);

    socket.rejectUpgrade(403, '{"error":"Forbidden"}');

    await expect(opening).rejects.toThrow("HTTP 403");
    for (const type of ["open", "error", "close", "unexpected-response"]) {
      expect(socket.listenerCount(type)).toBe(0);
    }
  });

  test("caps the rejection body read at 2 KB", async () => {
    const socket = new FakeSocket("ws://127.0.0.1:4500/ws");
    const opening = waitForSocketOpen(socket);

    socket.rejectUpgrade(403, "x".repeat(5000));

    await expect(opening).rejects.toThrow(`HTTP 403: ${"x".repeat(2048)}`);
    expect(socket.listenerCount("unexpected-response")).toBe(0);
  });

  test("reports the partial rejection body after the one-second timeout", async () => {
    const socket = new FakeSocket("ws://127.0.0.1:4500/ws");
    const opening = waitForSocketOpen(socket);
    const response = Object.assign(new EventEmitter(), { statusCode: 401 });

    socket.emit("unexpected-response", { abort: () => {} }, response);
    response.emit("data", Buffer.from("partial"));

    await expect(opening).rejects.toThrow("HTTP 401: partial");
    for (const type of ["open", "error", "close", "unexpected-response"]) {
      expect(socket.listenerCount(type)).toBe(0);
    }
  });

  test("reports a DOM-shaped ErrorEvent by its message, not as [object ...]", async () => {
    const socket = new FakeSocket("ws://127.0.0.1:4500/ws");
    const opening = waitForSocketOpen(socket);

    // Bun delivers an ErrorEvent for a refused upgrade; `String(event)` on it
    // is "[object ErrorEvent]", which hides the only useful part.
    socket.emit(
      "error",
      Object.assign(new Event("error"), {
        error: new Error("WebSocket connection to 'ws://x/ws' failed"),
      }),
    );

    await expect(opening).rejects.toThrow(
      "App-server WebSocket failed to open: WebSocket connection to 'ws://x/ws' failed",
    );
    expect(socket.listenerCount("error")).toBe(0);
  });

  test("does not rely on ws's once shim, which throws under Bun", async () => {
    const socket = new FakeSocket("ws://127.0.0.1:4500/ws");
    // Reproduce Bun's EventTarget shim: an `error` listener registered with
    // `{ once: true }` is delivered, removes itself, and the shim then treats
    // the event as unhandled and throws ERR_UNHANDLED_ERROR from a later tick.
    // `waitForSocketOpen` must therefore never route an `error` through `once`.
    let onceCalls = 0;
    const shimmed = socket as unknown as {
      once?: (type: string, listener: Listener) => void;
    };
    shimmed.once = (type, listener) => {
      onceCalls += 1;
      socket.addEventListener(type, listener);
      queueMicrotask(() => {
        throw new Error(
          `Unhandled error. (${type} delivered through the Bun once shim)`,
        );
      });
    };

    const opening = waitForSocketOpen(socket);
    socket.emit("error", new Error("connection reset"));

    await expect(opening).rejects.toThrow(
      "App-server WebSocket failed to open: connection reset",
    );
    expect(onceCalls).toBe(0);
    // Let the microtask queue drain so a shimmed `once` would throw here.
    await Promise.resolve();
    expect(socket.listenerCount("error")).toBe(0);
  });

  test("wraps sync, abort, and input commands", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const sent: string[] = [];
    client.onSend((command) => {
      sent.push(command.type);
    });

    const runtime = { agent_id: "agent-1", conversation_id: "conv-1" };
    const syncPromise = client.sync({
      runtime,
      recover_approvals: false,
      force_device_status: true,
    });
    expect(JSON.parse(control.sent[0] ?? "{}")).toMatchObject({
      type: "sync",
      request_id: "sync-1",
      runtime,
    });
    control.receive({
      type: "sync_response",
      request_id: "sync-1",
      runtime,
      success: true,
    });
    expect((await syncPromise).success).toBe(true);

    const toolUpdatePromise = client.runtimeExternalToolsUpdate({
      updates: [
        {
          runtimes: [runtime],
          external_tools: [
            {
              tools: [
                {
                  name: "MessageChannel",
                  description: "Deliver a channel message",
                  parameters: { type: "object", properties: {} },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(JSON.parse(control.sent[1] ?? "{}")).toMatchObject({
      type: "runtime_external_tools_update",
      request_id: "runtime-external-tools-2",
      updates: [{ runtimes: [runtime] }],
    });
    control.receive({
      type: "runtime_external_tools_update_response",
      request_id: "runtime-external-tools-2",
      success: true,
    });
    expect((await toolUpdatePromise).success).toBe(true);

    const abortPromise = client.abort({ runtime });
    expect(JSON.parse(control.sent[2] ?? "{}")).toMatchObject({
      type: "abort_message",
      request_id: "abort-3",
      runtime,
    });
    control.receive({
      type: "abort_message_response",
      request_id: "abort-3",
      runtime,
      aborted: false,
      success: true,
    });
    expect((await abortPromise).aborted).toBe(false);

    client.input({
      runtime,
      payload: {
        kind: "create_message",
        messages: [{ role: "user", content: "hello" }],
      },
    });
    expect(JSON.parse(control.sent[3] ?? "{}")).toMatchObject({
      type: "input",
      runtime,
      payload: { kind: "create_message" },
    });
    expect(sent).toEqual([
      "sync",
      "runtime_external_tools_update",
      "abort_message",
      "input",
    ]);
  });

  test("wraps resume_queue requests", async () => {
    const { client, control } = createFakeClient();
    control.open();
    const runtime = { agent_id: "agent-1", conversation_id: "conv-1" };

    const resumePromise = client.resumeQueue({ runtime });
    expect(JSON.parse(control.sent[0] ?? "{}")).toMatchObject({
      type: "resume_queue",
      request_id: "resume-queue-1",
      runtime,
    });
    control.receive({
      type: "resume_queue_response",
      request_id: "resume-queue-1",
      runtime,
      resumed: 2,
      success: true,
    });
    expect((await resumePromise).resumed).toBe(2);
  });

  test("wraps conversation list requests", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const responsePromise = client.conversationList({
      query: { agent_id: "agent-1", limit: 10 },
    });

    expect(JSON.parse(control.sent[0] ?? "{}")).toMatchObject({
      type: "conversation_list",
      request_id: "conversation-list-1",
      query: { agent_id: "agent-1", limit: 10 },
    });

    control.receive({
      type: "conversation_list_response",
      request_id: "conversation-list-1",
      success: true,
      conversations: [{ id: "conv-1", agent_id: "agent-1" }],
    });

    const response = await responsePromise;
    expect(response.success).toBe(true);
    expect(response.conversations).toEqual([
      { id: "conv-1", agent_id: "agent-1" },
    ]);
  });

  test("wraps conversation compaction, including the F-04 topic report", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const responsePromise = client.conversationCompact({
      conversation_id: "conv-1",
    });

    expect(JSON.parse(control.sent[0] ?? "{}")).toMatchObject({
      type: "conversation_compact",
      request_id: "conversation-compact-1",
      conversation_id: "conv-1",
    });

    const topicReport = {
      model: "openai/gpt-5.5",
      overview: "## 故事梗概\nThey talked.",
      blocks: [
        {
          index: 1,
          title: "Alpha",
          summary: "alpha",
          created_by: "summarizer" as const,
          boundary_message_id: "msg-1",
          message_count: 3,
          tokens: 90,
          starts_at: "2026-01-01T00:00:00.000Z",
        },
      ],
      suggestion_index: 1,
      numbered_blocks: 1,
      degraded: false,
      usage: {
        prompt_tokens: 10,
        cached_input_tokens: 0,
        completion_tokens: 5,
        wall_ms: 100,
      },
      applied: {
        executed: true,
        kept_topic: "Alpha",
        folded_topics: ["Alpha"],
        messages_before: 4,
        messages_after: 2,
      },
    };
    control.receive({
      type: "conversation_compact_response",
      request_id: "conversation-compact-1",
      success: true,
      compaction: {
        num_messages_before: 4,
        num_messages_after: 2,
        summary: "They talked.",
      },
      topic_report: topicReport,
    });

    const response = await responsePromise;
    expect(response.success).toBe(true);
    expect(response.topic_report).toEqual(topicReport);
  });

  test("wraps conversation delete requests", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const responsePromise = client.conversationDelete({
      conversation_id: "conv-hidden-1",
    });

    expect(JSON.parse(control.sent[0] ?? "{}")).toMatchObject({
      type: "conversation_delete",
      request_id: "conversation-delete-1",
      conversation_id: "conv-hidden-1",
    });

    control.receive({
      type: "conversation_delete_response",
      request_id: "conversation-delete-1",
      success: true,
      conversation_id: "conv-hidden-1",
    });

    const response = await responsePromise;
    expect(response.success).toBe(true);
    expect(response.conversation_id).toBe("conv-hidden-1");
  });

  test("wraps conversation retrieve and message-list requests", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const retrievePromise = client.conversationRetrieve({
      conversation_id: "conv-hidden-1",
    });
    const retrieveSent = JSON.parse(control.sent[0] ?? "{}");
    expect(retrieveSent).toMatchObject({
      type: "conversation_retrieve",
      conversation_id: "conv-hidden-1",
    });
    control.receive({
      type: "conversation_retrieve_response",
      request_id: retrieveSent.request_id,
      success: true,
      conversation: { id: "conv-hidden-1", hidden: true },
    });
    expect((await retrievePromise).conversation).toMatchObject({
      id: "conv-hidden-1",
      hidden: true,
    });

    const messagesPromise = client.conversationMessagesList({
      conversation_id: "conv-hidden-1",
      query: { limit: 5 },
    });
    const messagesSent = JSON.parse(control.sent[1] ?? "{}");
    expect(messagesSent).toMatchObject({
      type: "conversation_messages_list",
      conversation_id: "conv-hidden-1",
      query: { limit: 5 },
    });
    control.receive({
      type: "conversation_messages_list_response",
      request_id: messagesSent.request_id,
      success: true,
      messages: [],
      next_before: null,
      has_more: false,
    });
    const messages = await messagesPromise;
    expect(messages.success).toBe(true);
    expect(messages.messages).toEqual([]);
  });

  test("requestCommand correlates an additive command family response", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const promise = client.requestCommand<DreamStatusResponseMessage>(
      {
        type: "dream_status",
        runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      },
      "dream_status_response",
    );
    const sent = JSON.parse(control.sent[0] ?? "{}");
    expect(sent).toMatchObject({
      type: "dream_status",
      request_id: "dream_status-1",
    });
    control.receive({
      type: "dream_status_response",
      request_id: "dream_status-1",
      success: true,
      status: null,
    });
    expect((await promise).success).toBe(true);
  });

  test("starts runtimes with external tools and responds to external tool calls", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const runtimeStart = client.runtimeStart({
      create_agent: { body: { name: "SDK test" } },
      create_conversation: { body: {} },
      external_tools: [
        {
          scope_id: "scope-1",
          tools: [
            {
              name: "lookup_ticket",
              description: "Lookup a ticket",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      ],
    });

    expect(JSON.parse(control.sent[0] ?? "{}")).toMatchObject({
      type: "runtime_start",
      external_tools: [
        {
          scope_id: "scope-1",
          tools: [{ name: "lookup_ticket" }],
        },
      ],
    });
    control.receive({
      type: "runtime_start_response",
      request_id: "runtime-start-1",
      success: true,
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      agent: { id: "agent-1" },
      conversation: { id: "conv-1" },
      created: { agent: true, conversation: true },
    });
    await runtimeStart;

    client.onExternalToolCall((request) => ({
      content: [{ type: "text", text: `ticket:${request.input.id}` }],
    }));
    control.receive({
      type: "external_tool_call_request",
      request_id: "external-tool-1",
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      scope_id: "scope-1",
      tool_call_id: "call-1",
      tool_name: "lookup_ticket",
      input: { id: "ABC-123" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(JSON.parse(control.sent.at(-1) ?? "{}")).toEqual({
      type: "external_tool_call_response",
      request_id: "external-tool-1",
      result: { content: [{ type: "text", text: "ticket:ABC-123" }] },
    });
  });

  test("supports ergonomic request construction", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    const responsePromise = client.request("agent_list", {
      query: { limit: 10 },
    });
    expect(JSON.parse(control.sent[0] ?? "{}")).toMatchObject({
      type: "agent_list",
      request_id: "agent_list-1",
      query: { limit: 10 },
    });

    control.receive({
      type: "agent_list_response",
      request_id: "agent_list-1",
      success: true,
      agents: [],
    });

    expect(await responsePromise).toMatchObject({
      type: "agent_list_response",
      success: true,
    });
  });

  test("supports forward-compatible compatibility adapter requests", async () => {
    const client = createAppServerClient({
      url: "ws://127.0.0.1:4500",
      WebSocket: FakeSocket,
    });
    const sent: string[] = [];
    client.onSend((command) => sent.push(command.type));

    const pending = client.requestRaw<{ type: string; request_id: string }>(
      {
        type: "future_command",
        request_id: "future-1",
      },
      {
        predicate: (
          message,
        ): message is {
          type: string;
          request_id: string;
        } =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "future_response",
      },
    );
    expect(sent).toEqual(["future_command"]);

    FakeSocket.instances[0]?.receive({
      type: "future_response",
      request_id: "future-1",
    });

    await expect(pending).resolves.toEqual({
      type: "future_response",
      request_id: "future-1",
    });
  });

  test("times out unanswered requests", async () => {
    const { client, control } = createFakeClient();
    control.open();
    await client.connect();

    await expect(
      client.sync({
        runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      }),
    ).rejects.toThrow("Timed out waiting for sync-1");
  });
});
