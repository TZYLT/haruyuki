import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  executeTool,
  getExecutionContextById,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import MonitorSchema from "@/tools/schemas/Monitor.json";
import {
  deferToolContextRelease,
  setRetainedContextReleaser,
} from "@/tools/tool-context-retention";
import { TOOLSET_CATALOG } from "@/tools/toolset-catalog";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import { buildBackgroundProcessSnapshot } from "@/websocket/listener/background-process-snapshot";
import {
  MONITOR_OUTPUT_FILE_BYTES,
  monitor,
  stopMonitorsForProcessExit,
} from "./monitor";
import { MONITOR_EVENT_BUFFER_CHARS } from "./monitor-event-stream";
import { backgroundProcesses } from "./process_manager";
import { task_stop } from "./task-stop";

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for monitor state");
    }
    await Bun.sleep(10);
  }
}

/** The output file path as the model sees it in the Monitor tool result. */
function outputFileOf(result: Awaited<ReturnType<typeof monitor>>): string {
  const outputFile = result.content[0]?.text.match(/^Output file: (.+)$/m)?.[1];
  if (!outputFile) throw new Error("Monitor result omitted its output file");
  return outputFile;
}

describe("Monitor", () => {
  let scratchpad: string;
  let previousScratchpad: string | undefined;
  let queuedMessages: QueuedMessage[];
  let childScriptIndex: number;

  function quoteCommandArgument(value: string): string {
    return process.platform === "win32"
      ? `"${value.replaceAll('"', '""')}"`
      : JSON.stringify(value);
  }

  function nodeCommand(script: string): string {
    const scriptPath = join(scratchpad, `monitor-child-${childScriptIndex}.js`);
    childScriptIndex += 1;
    writeFileSync(scriptPath, script);
    return `${quoteCommandArgument(process.execPath)} ${quoteCommandArgument(scriptPath)}`;
  }

  beforeEach(() => {
    previousScratchpad = process.env.HARUYUKI_SCRATCHPAD;
    scratchpad = mkdtempSync(join(tmpdir(), "monitor-test-"));
    process.env.HARUYUKI_SCRATCHPAD = scratchpad;
    queuedMessages = [];
    childScriptIndex = 0;
    clearPendingMessages();
    setMessageQueueAdder((message) => queuedMessages.push(message));
  });

  afterEach(() => {
    for (const processState of backgroundProcesses.values()) {
      processState.completionNotificationSuppressed = true;
      try {
        processState.process.kill("SIGKILL");
      } catch {
        // The source already ended.
      }
    }
    backgroundProcesses.clear();
    setMessageQueueAdder(null);
    clearPendingMessages();
    // manager.ts installs the production releaser at import; put an equivalent
    // one back so the rest of the worker keeps the real deferral behavior.
    setRetainedContextReleaser((id) => releaseToolExecutionContext(id));
    if (previousScratchpad === undefined) {
      delete process.env.HARUYUKI_SCRATCHPAD;
    } else {
      process.env.HARUYUKI_SCRATCHPAD = previousScratchpad;
    }
    rmSync(scratchpad, { recursive: true, force: true });
  });

  test("is exposed in the Anthropic and Codex toolsets", () => {
    expect(TOOLSET_CATALOG.default.tools).toContain("Monitor");
    expect(TOOLSET_CATALOG.codex.tools).toContain("Monitor");
  });

  test("matches the reference schema defaults and descriptions", () => {
    expect(MonitorSchema.required).toEqual(["description"]);
    expect(MonitorSchema).not.toHaveProperty("oneOf");
    expect(MonitorSchema.properties.description.description).toBe(
      "Clear, concise user-facing description of the update you are waiting for. This may be shown directly in chat, so make it grammatical by itself. Describe the expected event, not the polling command or monitor implementation. Prefer `CI results and review comments for the auth fix`, `Deployment completion or failure`, or `New errors in the API logs` over internal labels like `PR checks and state transitions`.",
    );
    expect(MonitorSchema.properties.timeout_ms).toMatchObject({
      minimum: 1000,
      default: 300000,
      description:
        "Kill the monitor after this deadline. Default 300000ms, max 3600000ms. Ignored when persistent is true.",
    });
    expect(MonitorSchema.properties.persistent).toMatchObject({
      default: false,
      description:
        "Run for the lifetime of the session (no timeout). Use for session-length watches like PR monitoring or log tails. Stop with TaskStop.",
    });
    expect(MonitorSchema.properties.ws.properties.protocols).not.toHaveProperty(
      "uniqueItems",
    );
  });

  test("validates source, timeout, and WebSocket inputs", async () => {
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 999,
        persistent: false,
        command: "echo hi",
      }),
    ).rejects.toThrow("timeout_ms");
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 1000,
        persistent: false,
        command: "echo hi",
        ws: { url: "wss://example.com" },
      }),
    ).rejects.toThrow("exactly one");
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 1000,
        persistent: false,
        ws: { url: "https://example.com" },
      }),
    ).rejects.toThrow("ASCII ws:// or wss://");
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 1000,
        persistent: false,
        ws: { url: "wss://example.com/a b" },
      }),
    ).rejects.toThrow("ASCII ws:// or wss://");
    await expect(
      monitor({
        description: "invalid",
        timeout_ms: 1000,
        persistent: false,
        ws: {
          url: "wss://example.com",
          protocols: ["events", "events"],
        },
      }),
    ).rejects.toThrow("unique");
    await expect(
      monitor({
        description: "invalid",
        command: "printf 'ok'\rprintf 'hidden'",
      }),
    ).rejects.toThrow("control characters");
  });

  test("does not start either source after its tool execution was interrupted", async () => {
    const controller = new AbortController();
    controller.abort();
    const size = backgroundProcesses.size;
    for (const source of [
      { command: nodeCommand("setInterval(() => {}, 1000)") },
      { ws: { url: "ws://127.0.0.1:1" } },
    ]) {
      await expect(
        monitor({
          ...source,
          description: "Interrupted before startup",
          persistent: true,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(backgroundProcesses.size).toBe(size);
    expect(queuedMessages).toEqual([]);
  });

  test("a pending tool-start handler cannot launch a monitor after interruption", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const prepared = await prepareToolExecutionContextForSpecificTools(
      ["Monitor"],
      {
        modEvents: {
          async emit(name) {
            if (name === "tool_start") {
              entered.resolve();
              await release.promise;
            }
            return { diagnostics: [], handlerCount: 1, name, results: [] };
          },
        },
      },
    );
    const size = backgroundProcesses.size;
    try {
      const execution = executeTool(
        "Monitor",
        {
          description: "Delayed startup",
          command: nodeCommand("setInterval(() => {}, 1000)"),
          persistent: true,
        },
        { toolContextId: prepared.contextId, signal: controller.signal },
      );
      await entered.promise;
      controller.abort();
      release.resolve();
      expect((await execution).status).toBe("error");
      expect(backgroundProcesses.size).toBe(size);
      expect(queuedMessages).toEqual([]);
    } finally {
      release.resolve();
      releaseToolExecutionContext(prepared.contextId);
    }
  });

  test("manager-created monitors keep the captured turn identity", async () => {
    const scope = {
      agentId: "agent-captured",
      conversationId: "conv-captured",
    };
    const prepared = await prepareToolExecutionContextForSpecificTools(
      ["Monitor"],
      { runtimeContext: scope },
    );
    try {
      const result = await runWithRuntimeContext(
        {
          agentId: "agent-other",
          conversationId: "conv-other",
        },
        () =>
          executeTool(
            "Monitor",
            {
              description: "Captured owner",
              command: nodeCommand('console.log("captured event")'),
              timeout_ms: 5000,
            },
            { toolContextId: prepared.contextId },
          ),
      );
      expect(result.status).toBe("success");
      await waitFor(() => queuedMessages.length > 0);
      expect(
        queuedMessages.every(
          (message) =>
            message.agentId === scope.agentId &&
            message.conversationId === scope.conversationId,
        ),
      ).toBe(true);
    } finally {
      releaseToolExecutionContext(prepared.contextId);
    }
  });

  test("accepts an empty ws placeholder and uses the reference defaults", async () => {
    const result = await monitor({
      description: "defaults",
      command: nodeCommand('process.stdout.write("done\\n")'),
      ws: { url: "", protocols: [] },
    });

    expect(result).toMatchObject({ timeoutMs: 300000, persistent: false });
    await waitFor(
      () => backgroundProcesses.get(result.taskId)?.status === "completed",
    );
  });

  test("streams command stdout as scoped notifications and records stderr", async () => {
    const result = await monitor({
      description: "build output",
      timeout_ms: 5000,
      persistent: false,
      command: nodeCommand(
        'process.stdout.write("first\\nsecond\\n"); process.stderr.write("warning\\n")',
      ),
      parentScope: { agentId: "agent-monitor", conversationId: "conv-monitor" },
    });

    expect(result.timeoutMs).toBe(5000);
    expect(result.persistent).toBe(false);
    expect(result.content[0]?.text).toContain(
      `Monitor started (task ${result.taskId}, timeout 5000ms)`,
    );
    await waitFor(
      () => backgroundProcesses.get(result.taskId)?.status === "completed",
    );

    const event = queuedMessages.find((message) =>
      message.text.includes("Monitor event"),
    );
    expect(event).toMatchObject({
      kind: "task_notification",
      agentId: "agent-monitor",
      conversationId: "conv-monitor",
    });
    expect(event?.text).toContain("first\nsecond");
    expect(event?.text).not.toContain("warning");

    const outputFile = outputFileOf(result);
    expect(outputFile).toBe(
      backgroundProcesses.get(result.taskId)?.outputFile as string,
    );
    const output = readFileSync(outputFile, "utf8");
    expect(output).toContain("first");
    expect(output).toContain("warning");
  });

  test("redacts split invocation secrets from notifications and stored output", async () => {
    const secret = "he$$o";
    const result = await monitor({
      description: "secret output",
      timeout_ms: 5000,
      persistent: false,
      command: nodeCommand(
        "const value = process.env.PASSWORD ?? ''; process.stdout.write(value.slice(0, 2)); setTimeout(() => process.stdout.write(value.slice(2) + '\\n'), 25)",
      ),
      secretEnv: { PASSWORD: secret },
    });

    await waitFor(
      () => backgroundProcesses.get(result.taskId)?.status === "completed",
    );
    const eventText = queuedMessages.map((message) => message.text).join("\n");
    expect(eventText).toContain("PASSWORD=&lt;REDACTED&gt;");
    expect(eventText).not.toContain(secret);

    const output = readFileSync(outputFileOf(result), "utf8");
    expect(output).toContain("PASSWORD=<REDACTED>");
    expect(output).not.toContain(secret);
  });

  test("persistent command monitors can be stopped with TaskStop", async () => {
    const result = await monitor({
      description: "long process",
      timeout_ms: 1000,
      persistent: true,
      command: nodeCommand(
        'process.stdout.write("pending\\n"); setInterval(() => {}, 1000)',
      ),
    });

    expect(result).toMatchObject({
      timeoutMs: 0,
      persistent: true,
    });
    await waitFor(() =>
      readFileSync(outputFileOf(result), "utf8").includes("pending"),
    );
    expect(await task_stop({ task_id: result.taskId })).toEqual({
      killed: true,
    });
    expect(backgroundProcesses.get(result.taskId)?.status).toBe("failed");
    expect(readFileSync(outputFileOf(result), "utf8")).toContain("pending");
    await Bun.sleep(250);
    expect(
      queuedMessages.some((message) => message.text.includes("Monitor event")),
    ).toBe(false);
  });

  test("reports whether a finished command monitor printed anything to stdout", async () => {
    const quiet = await monitor({
      description: "quiet source",
      timeout_ms: 5000,
      persistent: false,
      command: nodeCommand(
        'process.stderr.write("only stderr\\n"); process.stdout.write("\\n")',
      ),
    });
    const chatty = await monitor({
      description: "chatty source",
      timeout_ms: 5000,
      persistent: false,
      command: nodeCommand('process.stdout.write("line\\n")'),
    });
    await waitFor(() =>
      [quiet, chatty].every(
        (result) =>
          backgroundProcesses.get(result.taskId)?.status === "completed",
      ),
    );

    const summaryOf = (taskId: string) =>
      queuedMessages
        .find((message) =>
          message.text.includes(`<task-id>${taskId}</task-id>\n<status>`),
        )
        ?.text.match(/<summary>(.*)<\/summary>/)?.[1];
    expect(summaryOf(quiet.taskId)).toBe(
      'Monitor "quiet source" ended without producing output (exit 0)',
    );
    expect(summaryOf(chatty.taskId)).toBe(
      'Monitor "chatty source" stream ended',
    );
  });

  test("fails a command monitor when its output file cannot be written", async () => {
    const result = await monitor({
      description: "output write failure",
      timeout_ms: 5_000,
      persistent: false,
      command: nodeCommand(
        'process.stdout.write("start\\n"); setTimeout(() => process.stdout.write("after\\n"), 1000); setTimeout(() => {}, 30000)',
      ),
    });
    const processState = backgroundProcesses.get(result.taskId);
    expect(processState?.outputFile).toBeDefined();
    rmSync(processState?.outputFile ?? "", { force: true });
    mkdirSync(processState?.outputFile ?? "");

    await waitFor(
      () => backgroundProcesses.get(result.taskId)?.status === "failed",
    );
  });

  test("caps captured output files", async () => {
    const result = await monitor({
      description: "large output",
      timeout_ms: 5000,
      persistent: false,
      command: nodeCommand(
        `process.stdout.write("x".repeat(${MONITOR_OUTPUT_FILE_BYTES}), () => setTimeout(() => process.stdout.write("y"), 250))`,
      ),
    });

    await waitFor(
      () => backgroundProcesses.get(result.taskId)?.status === "completed",
    );
    const outputFile = backgroundProcesses.get(result.taskId)?.outputFile;
    expect(outputFile).toBeString();
    expect(statSync(outputFile as string).size).toBe(MONITOR_OUTPUT_FILE_BYTES);
    expect(readFileSync(outputFile as string, "utf8")).toContain(
      `[output truncated at ${MONITOR_OUTPUT_FILE_BYTES} bytes]`,
    );
  });

  test("reports command monitor timeouts", async () => {
    const result = await monitor({
      description: "slow process",
      timeout_ms: 1000,
      persistent: false,
      command: nodeCommand("setInterval(() => {}, 1000)"),
    });

    await waitFor(
      () => backgroundProcesses.get(result.taskId)?.status === "failed",
      4000,
    );
    expect(
      queuedMessages.some((message) =>
        message.text.includes("Monitor timed out — re-arm if needed."),
      ),
    ).toBe(true);
  });

  test("accepts an empty command placeholder and streams WebSocket frames", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("WebSocket test server did not expose a TCP port");
    }
    server.on("connection", (socket) => {
      socket.send("first\nsecond");
      socket.send(Buffer.from([1, 2, 3]), { binary: true });
      socket.close(1000, "\u001b[31mdone\u001b[0m");
    });

    try {
      const result = await runWithRuntimeContext({}, () =>
        monitor({
          description: "socket events",
          timeout_ms: 5000,
          persistent: false,
          command: "",
          ws: {
            url: `ws://127.0.0.1:${address.port}/events?token=secret`,
          },
        }),
      );
      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "completed",
      );

      const eventText = queuedMessages
        .map((message) => message.text)
        .join("\n");
      expect(eventText).toContain("first\nsecond");
      expect(eventText).toContain("[binary frame, 3 bytes]");
      expect(eventText).toContain("[WebSocket closed: 1000 done]");
      expect(queuedMessages.length).toBeGreaterThan(0);
      expect(backgroundProcesses.get(result.taskId)?.command).toBe(
        `ws://127.0.0.1:${address.port}/events`,
      );

      const output = readFileSync(outputFileOf(result), "utf8");
      expect(output).toContain("first");
      expect(output).toContain("binary frame, 3 bytes");
      expect(output).toContain("[WebSocket closed: 1000 done]");
      expect(output).not.toContain("\u001b[31m");
    } finally {
      for (const client of server.clients) {
        client.terminate();
      }
      server.close();
    }
  });

  test("fails a WebSocket monitor when its output file cannot be written", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("WebSocket test server did not expose a TCP port");
    }
    let sendFrame = (): void => {};
    const connected = new Promise<void>((resolve) => {
      server.once("connection", (socket) => {
        sendFrame = () => socket.send("frame");
        resolve();
      });
    });

    try {
      const result = await monitor({
        description: "socket output write failure",
        ws: { url: `ws://127.0.0.1:${address.port}` },
      });
      await connected;
      const processState = backgroundProcesses.get(result.taskId);
      expect(processState?.outputFile).toBeDefined();
      rmSync(processState?.outputFile ?? "", { force: true });
      mkdirSync(processState?.outputFile ?? "");

      sendFrame();

      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "failed",
      );
    } finally {
      for (const client of server.clients) {
        client.terminate();
      }
      server.close();
    }
  });

  test("drops oversized WebSocket frames before closing", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("WebSocket test server did not expose a TCP port");
    }
    server.on("connection", (socket) => {
      socket.send(Buffer.alloc(MONITOR_EVENT_BUFFER_CHARS + 1));
    });

    try {
      const result = await monitor({
        description: "large socket frame",
        ws: { url: `ws://127.0.0.1:${address.port}` },
      });
      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "failed",
      );

      const eventText = queuedMessages
        .map((message) => message.text)
        .join("\n");
      expect(eventText).toContain(
        `[Dropped ${MONITOR_EVENT_BUFFER_CHARS + 1}-byte frame (exceeds ${MONITOR_EVENT_BUFFER_CHARS}); closing]`,
      );
    } finally {
      for (const client of server.clients) {
        client.terminate();
      }
      server.close();
    }
  });

  test("persistent WebSocket monitors can be stopped with TaskStop", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("WebSocket test server did not expose a TCP port");
    }
    server.on("connection", (socket) => socket.send("pending"));

    try {
      const result = await monitor({
        description: "persistent socket",
        timeout_ms: 1000,
        persistent: true,
        ws: { url: `ws://127.0.0.1:${address.port}` },
      });
      await waitFor(() =>
        readFileSync(outputFileOf(result), "utf8").includes("pending"),
      );
      expect(await task_stop({ task_id: result.taskId })).toEqual({
        killed: true,
      });
      await Bun.sleep(250);
      expect(backgroundProcesses.get(result.taskId)?.status).toBe("failed");
      expect(
        queuedMessages.some((message) =>
          message.text.includes("Monitor event"),
        ),
      ).toBe(false);
    } finally {
      for (const client of server.clients) {
        client.terminate();
      }
      server.close();
    }
  });

  test("force-stops running monitors when the process exits", () => {
    const signals: Array<string | number | undefined> = [];
    backgroundProcesses.set("monitor_exit", {
      process: {
        kill(signal) {
          signals.push(signal);
        },
      },
      command: "watch",
      stdout: [],
      stderr: [],
      status: "running",
      exitCode: null,
      kind: "monitor",
    });

    stopMonitorsForProcessExit();

    expect(signals).toEqual(["SIGKILL"]);
    expect(backgroundProcesses.get("monitor_exit")).toMatchObject({
      status: "failed",
      completionNotificationSuppressed: true,
    });
  });

  describe("script source", () => {
    let contextId: string;

    // A script runs over the launching turn's tool snapshot, so the launch
    // needs a real prepared context rather than a bare id.
    beforeEach(async () => {
      const prepared = await prepareToolExecutionContextForSpecificTools(
        ["Monitor"],
        {},
      );
      contextId = prepared.contextId;
    });

    afterEach(() => {
      releaseToolExecutionContext(contextId);
    });

    function startScript(
      script: string,
      extra: {
        timeout_ms?: number;
        persistent?: boolean;
        args?: unknown;
        parentScope?: { agentId: string; conversationId: string };
      } = {},
    ) {
      return runWithRuntimeContext({ toolContextId: contextId }, () =>
        monitor({ description: "script watch", script, ...extra }),
      );
    }

    function completionsFor(taskId: string): QueuedMessage[] {
      return queuedMessages.filter(
        (message) =>
          message.text.includes(`<task-id>${taskId}</task-id>`) &&
          message.text.includes("<status>"),
      );
    }

    test("the schema documents the script source and its args", () => {
      expect(MonitorSchema.properties.script).toMatchObject({
        type: "string",
        minLength: 1,
      });
      expect(MonitorSchema.properties.script.description).toContain("emit");
      expect(MonitorSchema.properties.args).toMatchObject({ type: "object" });
      expect(MonitorSchema.properties.ws.description).toContain(
        "command or script",
      );
      // "Exactly one source" is a runtime rule, not a schema combinator: the
      // reference schema has no oneOf and existing callers rely on that.
      expect(MonitorSchema).not.toHaveProperty("oneOf");
    });

    test("requires exactly one source and a non-empty script", async () => {
      await expect(
        monitor({
          description: "two sources",
          command: "echo hi",
          script: "1",
        }),
      ).rejects.toThrow("exactly one");
      await expect(
        monitor({
          description: "two sources",
          ws: { url: "wss://example.com" },
          script: "1",
        }),
      ).rejects.toThrow("exactly one");
      await expect(monitor({ description: "no source" })).rejects.toThrow(
        "exactly one",
      );
      await expect(
        monitor({ description: "blank script", script: "   \n " }),
      ).rejects.toThrow("must not be empty");
      await expect(
        monitor({ description: "bad script", script: 42 as unknown as string }),
      ).rejects.toThrow("must be a string");
      await expect(
        monitor({
          description: "args on command",
          command: "echo hi",
          args: {},
        }),
      ).rejects.toThrow("only for a script");
    });

    test("needs the turn's tool context", async () => {
      await expect(
        runWithRuntimeContext({}, () =>
          monitor({ description: "no context", script: "return 1" }),
        ),
      ).rejects.toThrow("needs the turn's tool context.");
      expect(backgroundProcesses.size).toBe(0);
    });

    test("runs the script and reports one completion with its output", async () => {
      const result = await startScript(
        'emit({ note: args.note }); await sleep(5); return "done";',
        { timeout_ms: 5000, args: { note: "first event" } },
      );

      expect(result.timeoutMs).toBe(5000);
      expect(result.content[0]?.text).toContain(
        `Monitor started (task ${result.taskId}, timeout 5000ms)`,
      );
      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "completed",
      );

      // One emit, one event, plus exactly one completion notification.
      const completions = completionsFor(result.taskId);
      expect(completions).toHaveLength(1);
      const completion = completions[0];
      if (!completion) throw new Error("missing completion notification");
      expect(completion.text).toContain("<status>completed</status>");
      expect(completion.text).toContain(
        'Monitor "script watch" script finished',
      );
      const outputFile = outputFileOf(result);
      expect(completion.text).toContain(
        `Full transcript available at: ${outputFile}`,
      );
      expect(
        queuedMessages.filter((message) =>
          message.text.includes("Monitor event"),
        ),
      ).toHaveLength(1);
      expect(
        queuedMessages.some((message) => message.text.includes("first event")),
      ).toBe(true);

      const output = readFileSync(outputFile, "utf8");
      expect(output).toContain("first event");
      expect(output).toContain("[result] done");
    });

    test("a script error finishes the monitor as failed, once", async () => {
      const result = await startScript(
        'emit("before"); throw new Error("boom");',
        { timeout_ms: 5000 },
      );

      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "failed",
      );
      const completions = completionsFor(result.taskId);
      expect(completions).toHaveLength(1);
      const completion = completions[0];
      if (!completion) throw new Error("missing completion notification");
      expect(completion.text).toContain("<status>failed</status>");
      expect(completion.text).toContain("script failed (exit 1)");
      expect(readFileSync(outputFileOf(result), "utf8")).toContain(
        "[error] Error: boom",
      );
    });

    test("the deadline queues a timeout event and fails without a second notice", async () => {
      const result = await startScript("await sleep(5000); return 1;", {
        timeout_ms: 1000,
      });

      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "failed",
        6000,
      );
      await waitFor(() =>
        queuedMessages.some((message) =>
          message.text.includes("Monitor timed out after 1000ms"),
        ),
      );
      // The deadline owns the outcome; the completion notice stays suppressed.
      expect(completionsFor(result.taskId)).toHaveLength(0);
      // The stop finalizes the entry before the unwinding run writes its line.
      await waitFor(() =>
        readFileSync(outputFileOf(result), "utf8").includes(
          "[error] timeout after 1000ms",
        ),
      );
    });

    test("TaskStop fails the script and does not notify", async () => {
      const result = await startScript("await sleep(60000); return 1;", {
        timeout_ms: 1000,
        persistent: true,
      });

      expect(await task_stop({ task_id: result.taskId })).toEqual({
        killed: true,
      });
      await waitFor(() =>
        readFileSync(outputFileOf(result), "utf8").includes(
          "Monitor stopped via TaskStop",
        ),
      );
      await Bun.sleep(100);
      expect(backgroundProcesses.get(result.taskId)?.status).toBe("failed");
      expect(completionsFor(result.taskId)).toHaveLength(0);
      expect(
        queuedMessages.filter((message) =>
          message.text.includes("Monitor event"),
        ),
      ).toHaveLength(0);
    });

    test("appears in the background process snapshot as a script source", async () => {
      const scope = { agentId: "agent-script", conversationId: "conv-script" };
      const result = await startScript("await sleep(60000); return 1;", {
        timeout_ms: 1000,
        persistent: true,
        parentScope: scope,
      });

      try {
        const entry = buildBackgroundProcessSnapshot(
          scope.agentId,
          scope.conversationId,
        ).find((summary) => summary.process_id === result.taskId);
        expect(entry).toMatchObject({
          kind: "monitor",
          source: "script",
          description: "script watch",
          persistent: true,
          status: "running",
        });
      } finally {
        await task_stop({ task_id: result.taskId });
      }
    });

    test("a deferred release runs once the script lets go of the context", async () => {
      const released: string[] = [];
      setRetainedContextReleaser((id) => released.push(id));
      const result = await startScript("await sleep(200); return 'done';", {
        timeout_ms: 5000,
      });

      // The launching turn ends while the loop still runs.
      expect(deferToolContextRelease(contextId)).toBe(true);
      expect(released).toEqual([]);
      expect(getExecutionContextById(contextId)).toBeDefined();

      await waitFor(
        () => backgroundProcesses.get(result.taskId)?.status === "completed",
      );
      expect(released).toEqual([contextId]);
    });
  });
});
