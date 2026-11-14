import { afterEach, describe, expect, test } from "bun:test";
import type { ExternalToolCall } from "./external-tool-call";
import type { OpenCodeEvent } from "./opencode-server";
import {
  closeOpenCodeSessions,
  getOpenCodeSession,
  getOpenCodeSessionIds,
  type OpenCodeSessionDeps,
  type OpenCodeSessionServer,
  type OpenCodeTurnOptions,
  parseOpenCodeModel,
  runOpenCodeTurn,
  sendOpenCodeMessage,
} from "./opencode-session";

interface Reply {
  info: {
    role: string;
    providerID?: string;
    modelID?: string;
    error?: { name: string; data?: { message?: string } };
  };
  parts: Array<{ type: string; text?: string }>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

class FakeOpenCodeServer implements OpenCodeSessionServer {
  readonly requests: Array<{
    path: string;
    body?: unknown;
    longRunning: boolean;
  }> = [];
  readonly messages: Array<Deferred<Reply>> = [];
  readonly closes: Array<Error | undefined> = [];
  readonly connectSignals: Array<AbortSignal | undefined> = [];
  directory = "";
  private listener?: (event: OpenCodeEvent) => void;
  private readonly stream = deferred<void>();

  constructor(private readonly session: { id: string; directory: string }) {
    // A server closed before `events()` rejects this stream; keep it observed.
    void this.stream.promise.catch(() => undefined);
  }

  async connect(signal?: AbortSignal): Promise<void> {
    this.connectSignals.push(signal);
    signal?.throwIfAborted();
  }

  async request<T>(
    path: string,
    body?: unknown,
    longRunning = false,
  ): Promise<T> {
    this.requests.push({ path, body, longRunning });
    if (path === "/session") return this.session as T;
    if (path.endsWith("/message")) {
      const reply = deferred<Reply>();
      this.messages.push(reply);
      return (await reply.promise) as T;
    }
    if (path.endsWith("/abort")) return {} as T;
    if (path.startsWith("/session/")) return this.session as T;
    throw new Error(`unexpected OpenCode request ${path}`);
  }

  async events(
    onEvent: (event: OpenCodeEvent) => void,
  ): Promise<{ completion: Promise<void> }> {
    this.listener = onEvent;
    return { completion: this.stream.promise };
  }

  setDirectory(directory: string): void {
    this.directory = directory;
  }

  async close(reason?: Error): Promise<void> {
    this.closes.push(reason);
    this.stream.reject(new Error("OpenCode event stream closed"));
  }

  emit(event: OpenCodeEvent): void {
    this.listener?.(event);
  }
}

function assistant(text: string): Reply {
  return {
    info: { role: "assistant", providerID: "opencode", modelID: "big-pickle" },
    parts: [{ type: "text", text }],
  };
}

function turnOptions(
  overrides: Partial<OpenCodeTurnOptions> = {},
): OpenCodeTurnOptions {
  return {
    prompt: "do it",
    parentAgentId: "parent",
    cwd: "/work",
    ...overrides,
  };
}

function followup(prompt: string, sessionId = "ses_created") {
  return { prompt, sessionId, parentAgentId: "parent", cwd: "/work" };
}

function replyAt(server: FakeOpenCodeServer, index: number): Deferred<Reply> {
  const reply = server.messages[index];
  if (!reply) throw new Error(`message ${index} was not submitted`);
  return reply;
}

function depsFor(
  server: OpenCodeSessionServer,
  env: NodeJS.ProcessEnv = {},
  onCreate?: (env: NodeJS.ProcessEnv) => void,
): OpenCodeSessionDeps {
  return {
    env,
    createServer: (_cwd, childEnv) => {
      onCreate?.(childEnv);
      return server;
    },
  };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

afterEach(async () => {
  await closeOpenCodeSessions();
});

describe("parseOpenCodeModel", () => {
  test("splits provider/model and rejects malformed selectors", () => {
    expect(parseOpenCodeModel("opencode/big-pickle")).toEqual({
      providerID: "opencode",
      modelID: "big-pickle",
    });
    expect(parseOpenCodeModel(undefined)).toBeUndefined();
    expect(() => parseOpenCodeModel("opencode")).toThrow("provider/model");
    expect(() => parseOpenCodeModel("/big-pickle")).toThrow("provider/model");
  });
});

describe("runOpenCodeTurn", () => {
  test("creates a session with POST /session and returns the assistant text", async () => {
    const server = new FakeOpenCodeServer({
      id: "ses_created",
      directory: "/work",
    });
    let childEnv: NodeJS.ProcessEnv | undefined;
    const deps = depsFor(server, { HARUYUKI_SUBAGENT_DEPTH: "1" }, (env) => {
      childEnv = env;
    });

    const completion = runOpenCodeTurn(
      turnOptions({ model: "opencode/big-pickle", mcpReminder: "remember" }),
      deps,
    );
    await waitFor(() => server.messages.length === 1, "message submission");

    expect(server.requests[0]).toMatchObject({ path: "/session", body: {} });
    expect(server.directory).toBe("/work");
    expect(childEnv?.HARUYUKI_AGENT_ID).toBe("parent");
    expect(childEnv?.HARUYUKI_PARENT_AGENT_ID).toBe("parent");
    expect(childEnv?.HARUYUKI_CODE_AGENT_ROLE).toBe("subagent");
    expect(childEnv?.HARUYUKI_SUBAGENT_DEPTH).toBe("2");

    replyAt(server, 0).resolve(assistant("all done"));
    const result = await completion;

    expect(result).toMatchObject({
      success: true,
      report: "all done",
      agentId: "opencode_ses_created",
      runtimeSessionId: "ses_created",
      model: "opencode/big-pickle",
    });
    expect(result.error).toBeUndefined();
    expect(
      server.requests.find(
        (call) => call.path === "/session/ses_created/message",
      )?.body,
    ).toEqual({
      parts: [{ type: "text", text: "do it" }],
      model: { providerID: "opencode", modelID: "big-pickle" },
      system: "remember",
    });
  });

  test("resumes an existing session with GET /session/<id> and no POST", async () => {
    const server = new FakeOpenCodeServer({
      id: "ses_existing",
      directory: "/work",
    });
    const completion = runOpenCodeTurn(
      turnOptions({ resumeSessionId: "ses_existing" }),
      depsFor(server),
    );
    await waitFor(() => server.messages.length === 1, "message submission");

    expect(server.requests[0]).toMatchObject({
      path: "/session/ses_existing",
      longRunning: false,
    });
    expect(server.requests[0]?.body).toBeUndefined();
    expect(
      server.requests.some(
        (call) => call.path === "/session" && call.body !== undefined,
      ),
    ).toBe(false);

    replyAt(server, 0).resolve(assistant("resumed"));
    const result = await completion;
    expect(result).toMatchObject({
      success: true,
      report: "resumed",
      agentId: "opencode_ses_existing",
      runtimeSessionId: "ses_existing",
    });
  });

  test("returns a failure result for an invalid session id", async () => {
    const server = new FakeOpenCodeServer({
      id: "not-a-session",
      directory: "/work",
    });
    const result = await runOpenCodeTurn(turnOptions(), depsFor(server));

    expect(result.success).toBe(false);
    expect(result.error).toContain("invalid session ID");
    expect(server.messages).toHaveLength(0);
    expect(server.closes).toHaveLength(1);
    expect(getOpenCodeSession("not-a-session")).toBeUndefined();
  });

  test("rejects a malformed resume id without contacting a server", async () => {
    let created = 0;
    const result = await runOpenCodeTurn(
      turnOptions({ resumeSessionId: "ses_bad/id" }),
      depsFor(
        new FakeOpenCodeServer({ id: "ses_x", directory: "/work" }),
        {},
        () => {
          created++;
        },
      ),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid OpenCode session ID");
    expect(created).toBe(0);
  });

  test("disposes the session when OpenCode asks for permission", async () => {
    const server = new FakeOpenCodeServer({
      id: "ses_created",
      directory: "/work",
    });
    const completion = runOpenCodeTurn(turnOptions(), depsFor(server));
    await waitFor(() => server.messages.length === 1, "message submission");

    server.emit({
      type: "permission.asked",
      properties: { sessionID: "ses_created" },
    });
    const result = await completion;

    expect(result.success).toBe(false);
    expect(result.error).toContain("requires interactive permission");
    expect(server.closes).toHaveLength(1);
    expect(getOpenCodeSession("ses_created")).toBeUndefined();
  });

  test("reports each completed tool part once", async () => {
    const server = new FakeOpenCodeServer({
      id: "ses_created",
      directory: "/work",
    });
    const calls: ExternalToolCall[] = [];
    const completion = runOpenCodeTurn(
      turnOptions({ onToolCall: (call) => calls.push(call) }),
      depsFor(server),
    );
    await waitFor(() => server.messages.length === 1, "message submission");

    const part = {
      sessionID: "ses_created",
      type: "tool",
      callID: "call-1",
      tool: "bash",
      state: { status: "pending", input: { command: "ls" } },
    };
    server.emit({
      type: "message.part.updated",
      properties: { sessionID: "ses_created", part },
    });
    expect(calls).toHaveLength(0);

    const completed = {
      ...part,
      state: { status: "completed", input: { command: "ls" } },
    };
    for (let repeat = 0; repeat < 2; repeat++) {
      server.emit({
        type: "message.part.updated",
        properties: { sessionID: "ses_created", part: completed },
      });
    }
    expect(calls).toEqual([
      { id: "call-1", name: "bash", input: { command: "ls" } },
    ]);

    replyAt(server, 0).resolve(assistant("done"));
    await completion;
  });

  test("aborts an in-flight turn when the signal fires", async () => {
    const server = new FakeOpenCodeServer({
      id: "ses_created",
      directory: "/work",
    });
    const controller = new AbortController();
    const completion = runOpenCodeTurn(
      turnOptions({ signal: controller.signal }),
      depsFor(server),
    );
    await waitFor(() => server.messages.length === 1, "message submission");

    controller.abort();
    const result = await completion;

    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(server.closes).toHaveLength(1);
  });
});

describe("sendOpenCodeMessage", () => {
  test("steers a busy session through abort and resubmit", async () => {
    const server = new FakeOpenCodeServer({
      id: "ses_created",
      directory: "/work",
    });
    const completion = runOpenCodeTurn(
      turnOptions({ prompt: "first" }),
      depsFor(server),
    );
    await waitFor(() => server.messages.length === 1, "message submission");

    const receipt = await sendOpenCodeMessage(
      followup("second"),
      depsFor(server),
    );

    expect(receipt.mode).toBe("steered");
    expect(receipt.completion).toBeUndefined();
    expect(server.requests.map((call) => call.path)).toContain(
      "/session/ses_created/abort",
    );
    expect(server.messages).toHaveLength(2);

    replyAt(server, 0).resolve(assistant("stale"));
    replyAt(server, 1).resolve(assistant("steered answer"));
    const result = await completion;
    expect(result.report).toBe("steered answer");
  });

  test("starts a new turn when idle and interrupts it", async () => {
    const server = new FakeOpenCodeServer({
      id: "ses_created",
      directory: "/work",
    });
    const deps = depsFor(server);
    const first = runOpenCodeTurn(turnOptions({ prompt: "first" }), deps);
    await waitFor(() => server.messages.length === 1, "first message");
    replyAt(server, 0).resolve(assistant("first answer"));
    await first;

    const receipt = await sendOpenCodeMessage(followup("next"), deps);
    expect(receipt.mode).toBe("new_turn");
    expect(receipt.sessionId).toBe("ses_created");
    expect(receipt.completion).toBeDefined();
    expect(receipt.interrupt).toBeDefined();
    await waitFor(() => server.messages.length === 2, "second message");
    expect(
      server.requests.find(
        (call) => call.path === "/session/ses_created/message",
      )?.body,
    ).toMatchObject({ parts: [{ type: "text", text: "first" }] });

    await receipt.interrupt?.();
    const completion = receipt.completion;
    if (!completion) throw new Error("interruptible turn has no completion");
    const result = await completion;
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(server.closes).toHaveLength(1);
  });
});

describe("session lifecycle", () => {
  test("closeOpenCodeSessions clears the session map", async () => {
    const server = new FakeOpenCodeServer({
      id: "ses_created",
      directory: "/work",
    });
    const completion = runOpenCodeTurn(turnOptions(), depsFor(server));
    await waitFor(() => server.messages.length === 1, "message submission");
    replyAt(server, 0).resolve(assistant("done"));
    await completion;

    expect(getOpenCodeSession("ses_created")).toEqual({
      sessionId: "ses_created",
      agentId: "opencode_ses_created",
      busy: false,
      model: undefined,
    });
    expect(getOpenCodeSessionIds()).toContain("ses_created");

    await closeOpenCodeSessions();

    expect(getOpenCodeSession("ses_created")).toBeUndefined();
    expect(getOpenCodeSessionIds()).toEqual([]);
    expect(server.closes).toHaveLength(1);
  });
});
