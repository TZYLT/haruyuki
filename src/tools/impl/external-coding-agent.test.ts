import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubagentResult } from "@/agent/subagents";
import { taskEventsFileFor } from "@/tools/impl/task-transcript";
import {
  buildExternalCodingAgentCommand,
  buildExternalCodingAgentMcpReminder,
  createExternalCodingAgentConfig,
  formatExternalCodingAgentId,
  mergeSystemPromptParts,
  parseExternalCodingAgentId,
  parseExternalCodingAgentOutput,
  runExternalCodingAgent,
  selectExternalCodingAgentMcpEntries,
  validateExternalCodingAgentMcpOptions,
} from "./external-coding-agent";
import {
  type ExternalFollowupTaskResult,
  spawnExternalCodingAgentFollowup,
} from "./external-coding-agent-task";
import type { OpenCodeTurnOptions } from "./opencode-session";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

describe("external coding agent commands", () => {
  test("builds Claude Code JSON invocation with safe root-compatible permissions", () => {
    const command = buildExternalCodingAgentCommand({
      type: "claude-code",
      prompt: "Implement it",
      model: "opus",
      mcpReminder: "MCP reminder",
      cwd: "/repo",
    });
    expect(command.executable).toBe("claude");
    expect(command.args).toContain("stream-json");
    expect(command.args).toContain("--verbose");
    expect(command.args).toContain("acceptEdits");
    expect(command.args).not.toContain("--dangerously-skip-permissions");
    expect(command.args).toContain("--append-system-prompt");
    expect(command.args).not.toContain("Implement it");
    expect(command.stdin).toBe("Implement it");
  });

  test("uses Codex app-server instead of exec resume", () => {
    const command = buildExternalCodingAgentCommand({
      type: "codex",
      prompt: "Implement it",
      model: "gpt-test",
      mcpReminder: "MCP reminder",
      cwd: "/repo",
    });
    expect(command).toEqual({
      executable: "codex",
      args: ["app-server", "--stdio"],
    });
  });

  test.each([
    ["claude-code", `claude_${SESSION_ID}`],
    ["codex", `codex_${SESSION_ID}`],
  ] as const)("builds native %s resume commands", (type, agentId) => {
    const target = parseExternalCodingAgentId(agentId);
    expect(target).not.toBeNull();
    const command = buildExternalCodingAgentCommand({
      type,
      prompt: "Continue",
      resumeSessionId: target?.sessionId,
      cwd: "/repo",
    });
    if (type === "claude-code") {
      expect(command.args).toContain("--resume");
      expect(command.args).toContain(SESSION_ID);
    } else {
      expect(command.args).toEqual(["app-server", "--stdio"]);
      expect(command.args).not.toContain("resume");
    }
  });

  test("round-trips synthetic external agent IDs", () => {
    expect(
      parseExternalCodingAgentId(
        formatExternalCodingAgentId("claude-code", "session-1"),
      ),
    ).toBeNull();
    expect(
      parseExternalCodingAgentId(
        formatExternalCodingAgentId("claude-code", SESSION_ID),
      ),
    ).toEqual({ type: "claude-code", sessionId: SESSION_ID });
    expect(parseExternalCodingAgentId("agent-real")).toBeNull();
  });

  test("parses OpenCode session IDs and rejects foreign prefixes", () => {
    expect(
      parseExternalCodingAgentId(
        formatExternalCodingAgentId("opencode", "ses_abc"),
      ),
    ).toEqual({ type: "opencode", sessionId: "ses_abc" });
    // A UUID is not an OpenCode session, and an unknown prefix is not a worker.
    expect(
      parseExternalCodingAgentId(
        formatExternalCodingAgentId("opencode", SESSION_ID),
      ),
    ).toBeNull();
    expect(parseExternalCodingAgentId("opencode_ses_")).toBeNull();
    expect(parseExternalCodingAgentId("cursor_ses_abc")).toBeNull();
  });

  test("opencode never builds a CLI command", () => {
    expect(() =>
      buildExternalCodingAgentCommand({
        type: "opencode",
        prompt: "Implement it",
        cwd: "/repo",
      }),
    ).toThrow("managed OpenCode server");
  });

  test("opencode inherits the default launch profile", () => {
    expect(createExternalCodingAgentConfig("opencode")).toMatchObject({
      name: "opencode",
      allowedTools: "all",
      launchProfile: "default",
    });
  });
});

describe("external coding agent MCP metadata", () => {
  const inventory = [
    { name: "exa", toolCount: 2 },
    { name: "linear", toolCount: null },
  ];

  test("supports all and exact named subsets", () => {
    expect(selectExternalCodingAgentMcpEntries(inventory)).toEqual(inventory);
    expect(selectExternalCodingAgentMcpEntries(inventory, ["linear"])).toEqual([
      { name: "linear", toolCount: null },
    ]);
    expect(
      buildExternalCodingAgentMcpReminder([{ name: "exa", toolCount: 2 }]),
    ).toContain("MCP servers with available tools: exa (2 tools)");
  });

  test("fails missing subsets and servers without inheritance", () => {
    expect(() =>
      selectExternalCodingAgentMcpEntries(inventory, ["missing"]),
    ).toThrow("not available to the parent agent: missing");
    expect(
      validateExternalCodingAgentMcpOptions({
        inherit: false,
        servers: ["exa"],
      }),
    ).toBe("mcp.servers requires mcp.inherit to be true");
  });
});

describe("external coding agent output and preflight", () => {
  test.each(["claude-code", "codex"] as const)(
    "does not start %s preflight after cancellation",
    async (type) => {
      const controller = new AbortController();
      controller.abort(new Error("cancelled"));
      let preflightCalls = 0;
      const result = await runExternalCodingAgent(
        {
          type,
          prompt: "test",
          parentAgentId: "parent",
          signal: controller.signal,
        },
        {
          runPreflight: async () => {
            preflightCalls++;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("cancelled");
      expect(preflightCalls).toBe(0);
    },
  );

  test("parses Claude Code completion and native session id", () => {
    expect(
      parseExternalCodingAgentOutput(
        "claude-code",
        JSON.stringify({ result: "done", session_id: "claude-session" }),
      ),
    ).toEqual({ report: "done", sessionId: "claude-session" });
  });

  test("parses Codex JSONL completion and native thread id", () => {
    const output = [
      JSON.stringify({ type: "thread.started", thread_id: "codex-thread" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "done" },
      }),
    ].join("\n");
    expect(parseExternalCodingAgentOutput("codex", output)).toEqual({
      report: "done",
      sessionId: "codex-thread",
    });
  });

  test.each(["claude-code", "codex"] as const)(
    "returns clear unavailable executable failures for %s",
    async (type) => {
      const result = await runExternalCodingAgent(
        { type, prompt: "test", parentAgentId: "parent" },
        {
          runPreflight: async () => {
            throw new Error("Required executable was not found on PATH");
          },
        },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("not found on PATH");
    },
  );

  test("returns a clear Claude Code authentication failure", async () => {
    const type = "claude-code";
    const result = await runExternalCodingAgent(
      { type, prompt: "test", parentAgentId: "parent" },
      {
        runPreflight: async () => ({
          exitCode: 0,
          stdout: '{"loggedIn":false}',
          stderr: "",
        }),
      },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("authentication is not ready");
  });

  test("uses the Codex app-server turn even when native login status would fail", async () => {
    const preflightArgs: string[][] = [];
    const result = await runExternalCodingAgent(
      { type: "codex", prompt: "test", parentAgentId: "parent" },
      {
        runPreflight: async (_executable, args) => {
          preflightArgs.push(args);
          return { exitCode: 0, stdout: "codex-cli 0.151.0", stderr: "" };
        },
        runCodexTurn: async () => ({
          agentId: "codex_thread-1",
          report: "completed through configured provider",
          success: true,
        }),
      },
    );
    expect(preflightArgs).toEqual([["--version"]]);
    expect(result.success).toBe(true);
    expect(result.report).toContain("configured provider");
  });

  test("reports the real Codex turn's provider failure instead of declaring login success", async () => {
    const result = await runExternalCodingAgent(
      { type: "codex", prompt: "test", parentAgentId: "parent" },
      {
        runPreflight: async () => ({
          exitCode: 0,
          stdout: "codex-cli 0.151.0",
          stderr: "",
        }),
        runCodexTurn: async () => ({
          agentId: "parent",
          report: "",
          success: false,
          error: "No ChatGPT connection is available",
        }),
      },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("No ChatGPT connection");
  });

  test.each([
    ["claude-code", '{"loggedIn":true}', '{"result":"done","session_id":"c1"}'],
  ] as const)(
    "preserves parent identity and session id for %s",
    async (type, auth, output) => {
      let receivedEnv: NodeJS.ProcessEnv | undefined;
      const result = await runExternalCodingAgent(
        { type, prompt: "test", parentAgentId: "parent" },
        {
          runPreflight: async () => ({ exitCode: 0, stdout: auth, stderr: "" }),
          runProcess: async (_command, options) => {
            receivedEnv = options.env;
            return { exitCode: 0, stdout: output, stderr: "" };
          },
        },
      );
      expect(result.success).toBe(true);
      expect(result.agentId).toBe(
        type === "claude-code" ? "claude_c1" : "codex_x1",
      );
      expect(result.runtimeSessionId).toBe(
        type === "claude-code" ? "c1" : "x1",
      );
      expect(receivedEnv?.AGENT_ID).toBe("parent");
      expect(receivedEnv?.HARUYUKI_AGENT_ID).toBe("parent");
    },
  );
});

describe("external coding agent parent memory pointer", () => {
  const parentAgentId = "agent-external-parent";
  const ENV_KEYS = [
    "HARUYUKI_HOME",
    "HOME",
    "USERPROFILE",
    "HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL",
    "LETTA_LOCAL_BACKEND_DIR",
  ] as const;
  const originalEnv = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  ) as Record<(typeof ENV_KEYS)[number], string | undefined>;
  const tempRoots: string[] = [];

  function useParentMemoryHome(): string {
    const home = mkdtempSync(join(tmpdir(), "haruyuki-external-parent-"));
    tempRoots.push(home);
    process.env.HARUYUKI_HOME = home;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL;
    delete process.env.LETTA_LOCAL_BACKEND_DIR;
    mkdirSync(join(home, "agents", parentAgentId, "memory"), {
      recursive: true,
    });
    return home;
  }

  function appendedSystemPrompt(args: string[]): string | undefined {
    const index = args.indexOf("--append-system-prompt");
    return index >= 0 ? args[index + 1] : undefined;
  }

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root && existsSync(root)) {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("merges both fragments into one appended system prompt", () => {
    const note = "**Parent memory**: agent parent-memory-test";
    const command = buildExternalCodingAgentCommand({
      type: "claude-code",
      prompt: "Implement it",
      cwd: "/repo",
      parentMemoryNote: note,
      mcpReminder: "MCP reminder",
    });

    const systemPrompt = appendedSystemPrompt(command.args);
    expect(systemPrompt).toBe(`${note}\n\nMCP reminder`);
    expect(
      command.args.filter((arg) => arg === "--append-system-prompt"),
    ).toHaveLength(1);
  });

  test("keeps a lone fragment unchanged", () => {
    expect(mergeSystemPromptParts(undefined, "MCP reminder")).toBe(
      "MCP reminder",
    );
    expect(mergeSystemPromptParts(" only note ", undefined)).toBe("only note");
    expect(mergeSystemPromptParts(undefined, undefined)).toBeUndefined();
    expect(mergeSystemPromptParts("", "   ")).toBeUndefined();
  });

  test("Claude Code receives the MCP reminder and the parent pointer together", async () => {
    const home = useParentMemoryHome();
    let receivedArgs: string[] = [];
    const result = await runExternalCodingAgent(
      {
        type: "claude-code",
        prompt: "test",
        parentAgentId,
        mcpReminder: "MCP reminder",
      },
      {
        runPreflight: async () => ({
          exitCode: 0,
          stdout: '{"loggedIn":true}',
          stderr: "",
        }),
        runProcess: async (command) => {
          receivedArgs = command.args;
          return {
            exitCode: 0,
            stdout: '{"result":"done","session_id":"c1"}',
            stderr: "",
          };
        },
      },
    );

    expect(result.success).toBe(true);
    const systemPrompt = appendedSystemPrompt(receivedArgs);
    expect(systemPrompt).toContain("Parent memory");
    expect(systemPrompt).toContain(parentAgentId);
    expect(systemPrompt).toContain(
      join(home, "agents", parentAgentId, "memory"),
    );
    expect(systemPrompt).toContain("MCP reminder");
    expect(systemPrompt?.indexOf("Parent memory")).toBeLessThan(
      systemPrompt?.indexOf("MCP reminder") ?? -1,
    );
  });

  test("Codex receives the merged fragments as mcpReminder", async () => {
    const home = useParentMemoryHome();
    let receivedReminder: string | undefined;
    const result = await runExternalCodingAgent(
      {
        type: "codex",
        prompt: "test",
        parentAgentId,
        mcpReminder: "MCP reminder",
      },
      {
        runPreflight: async () => ({
          exitCode: 0,
          stdout: "codex-cli 0.151.0",
          stderr: "",
        }),
        runCodexTurn: async (options) => {
          receivedReminder = options.mcpReminder;
          return { agentId: parentAgentId, report: "done", success: true };
        },
      },
    );

    expect(result.success).toBe(true);
    expect(receivedReminder).toContain("Parent memory");
    expect(receivedReminder).toContain(parentAgentId);
    expect(receivedReminder).toContain(
      join(home, "agents", parentAgentId, "memory"),
    );
    expect(receivedReminder).toContain("MCP reminder");
  });

  test("omits the pointer when the parent memory directory is absent", async () => {
    const home = mkdtempSync(join(tmpdir(), "haruyuki-external-no-memory-"));
    tempRoots.push(home);
    process.env.HARUYUKI_HOME = home;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL;
    delete process.env.LETTA_LOCAL_BACKEND_DIR;

    let receivedArgs: string[] = [];
    await runExternalCodingAgent(
      {
        type: "claude-code",
        prompt: "test",
        parentAgentId,
        mcpReminder: "MCP reminder",
      },
      {
        runPreflight: async () => ({
          exitCode: 0,
          stdout: '{"loggedIn":true}',
          stderr: "",
        }),
        runProcess: async (command) => {
          receivedArgs = command.args;
          return {
            exitCode: 0,
            stdout: '{"result":"done","session_id":"c1"}',
            stderr: "",
          };
        },
      },
    );

    const systemPrompt = appendedSystemPrompt(receivedArgs);
    expect(systemPrompt).toBe("MCP reminder");
  });
});

describe("external coding agent event wiring", () => {
  const tempRoots: string[] = [];

  function outputFileFixture(): string {
    const dir = mkdtempSync(join(tmpdir(), "haruyuki-external-events-"));
    tempRoots.push(dir);
    return join(dir, "task_1.log");
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root && existsSync(root)) {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("derives task-event listeners from the output file", async () => {
    const outputFile = outputFileFixture();
    const result = await runExternalCodingAgent(
      { type: "codex", prompt: "test", parentAgentId: "parent", outputFile },
      {
        runPreflight: async () => ({
          exitCode: 0,
          stdout: "codex-cli 0.151.0",
          stderr: "",
        }),
        runCodexTurn: async (options) => {
          options.listeners?.onToolCall?.({
            id: "tool-1",
            name: "Bash",
            input: { command: "ls" },
          });
          options.listeners?.onToolResult?.({
            toolCallId: "tool-1",
            isError: false,
            output: "a.txt",
          });
          options.listeners?.onText?.("done");
          return { agentId: "codex_thread-1", report: "done", success: true };
        },
      },
    );

    expect(result.success).toBe(true);
    const events = readFileSync(taskEventsFileFor(outputFile), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((event) => event.type)).toEqual([
      "tool_call",
      "tool_result",
      "text",
    ]);
    expect(events[0]).toMatchObject({
      id: "tool-1",
      name: "Bash",
      input: { command: "ls" },
    });
    expect(events[1]).toMatchObject({
      tool_call_id: "tool-1",
      name: "Bash",
      is_error: false,
      output: "a.txt",
    });
    expect(events[2]).toMatchObject({ text: "done" });
  });

  test("passes explicit listeners through to the Claude Code session", async () => {
    const seen: string[] = [];
    const listeners = { onText: (text: string) => seen.push(text) };
    const result = await runExternalCodingAgent(
      {
        type: "claude-code",
        prompt: "test",
        parentAgentId: "parent",
        listeners,
      },
      {
        runPreflight: async () => ({
          exitCode: 0,
          stdout: '{"loggedIn":true}',
          stderr: "",
        }),
        runClaudeTurn: async (options) => {
          expect(options.listeners).toBe(listeners);
          options.listeners?.onText?.("hello");
          return { agentId: "claude_1", report: "done", success: true };
        },
      },
    );

    expect(result.success).toBe(true);
    expect(seen).toEqual(["hello"]);
  });

  test("creates no listeners when there is no output file", async () => {
    let received: unknown = "unset";
    const result = await runExternalCodingAgent(
      { type: "codex", prompt: "test", parentAgentId: "parent" },
      {
        runPreflight: async () => ({
          exitCode: 0,
          stdout: "codex-cli 0.151.0",
          stderr: "",
        }),
        runCodexTurn: async (options) => {
          received = options.listeners;
          return { agentId: "codex_thread-1", report: "done", success: true };
        },
      },
    );

    expect(result.success).toBe(true);
    expect(received).toBeUndefined();
  });
});

describe("opencode worker", () => {
  test("runs the managed OpenCode turn without a CLI preflight", async () => {
    const started: string[] = [];
    let received: OpenCodeTurnOptions | undefined;
    let preflightCalls = 0;
    const result = await runExternalCodingAgent(
      {
        type: "opencode",
        prompt: "fix the failing test",
        parentAgentId: "agent-parent",
        parentConversationId: "conv-1",
        cwd: "/repo",
        model: "openai/gpt-5",
        mcpReminder: "MCP reminder",
        onStarted: (agentId) => started.push(agentId),
      },
      {
        runPreflight: async () => {
          preflightCalls++;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        runOpenCodeTurn: async (options) => {
          received = options;
          options.onStarted?.("ses_abc");
          return {
            agentId: "opencode_ses_abc",
            runtimeSessionId: "ses_abc",
            report: "done",
            success: true,
          };
        },
      },
    );

    // No CLI, no auth probe: the managed server owns startup.
    expect(preflightCalls).toBe(0);
    expect(received?.prompt).toBe("fix the failing test");
    expect(received?.cwd).toBe("/repo");
    expect(received?.model).toBe("openai/gpt-5");
    expect(received?.mcpReminder).toContain("MCP reminder");
    expect(started).toEqual(["opencode_ses_abc"]);
    expect(result).toMatchObject({
      success: true,
      agentId: "opencode_ses_abc",
    });
  });

  test("does not start an OpenCode turn after cancellation", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    let turns = 0;
    const result = await runExternalCodingAgent(
      {
        type: "opencode",
        prompt: "test",
        parentAgentId: "parent",
        signal: controller.signal,
      },
      {
        runOpenCodeTurn: async () => {
          turns++;
          return { agentId: "parent", report: "", success: true };
        },
      },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(turns).toBe(0);
  });

  test("reports a failed OpenCode turn instead of throwing", async () => {
    const result = await runExternalCodingAgent(
      { type: "opencode", prompt: "test", parentAgentId: "parent" },
      {
        runOpenCodeTurn: async () => {
          throw new Error("opencode serve is not installed");
        },
      },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("not installed");
  });
});

describe("opencode follow-up", () => {
  const args = {
    agentId: "opencode_ses_abc",
    message: "also run the linter",
    parentScope: { agentId: "agent-parent", conversationId: "conv-1" },
  };

  test("steers a busy session without creating a task", async () => {
    const received: Array<{
      sessionId: string;
      prompt: string;
      parentAgentId: string;
    }> = [];
    const result: ExternalFollowupTaskResult =
      await spawnExternalCodingAgentFollowup(args, {
        sendOpenCodeMessage: async (options) => {
          received.push({
            sessionId: options.sessionId,
            prompt: options.prompt,
            parentAgentId: options.parentAgentId,
          });
          return { mode: "steered", sessionId: options.sessionId };
        },
        trackExternalFollowup: () => {
          throw new Error("a steered message must not create a task");
        },
      });

    expect(received).toEqual([
      {
        sessionId: "ses_abc",
        prompt: "also run the linter",
        parentAgentId: "agent-parent",
      },
    ]);
    // The launch task still owns completion, so no new ids are invented.
    expect(result).toMatchObject({ mode: "steered", taskId: "" });
  });

  test("tracks a new turn on an idle session", async () => {
    const completion: Promise<SubagentResult> = Promise.resolve({
      agentId: "opencode_ses_abc",
      report: "done",
      success: true,
    });
    let tracked:
      | {
          type: string;
          agentId: string;
          completion?: Promise<SubagentResult>;
          interrupt?: () => Promise<void>;
        }
      | undefined;
    const result: ExternalFollowupTaskResult =
      await spawnExternalCodingAgentFollowup(args, {
        sendOpenCodeMessage: async (options) => ({
          mode: "new_turn",
          sessionId: options.sessionId,
          completion,
          interrupt: async () => undefined,
        }),
        trackExternalFollowup: (input) => {
          tracked = input;
          return {
            taskId: "task_9",
            outputFile: "/tmp/task_9.log",
            subagentId: "subagent_9",
            abort: () => undefined,
          };
        },
      });

    expect(tracked?.type).toBe("opencode");
    expect(tracked?.completion).toBe(completion);
    expect(result).toMatchObject({ mode: "new_turn", taskId: "task_9" });
  });

  test("rejects an ID that is not an external worker", async () => {
    await expect(
      spawnExternalCodingAgentFollowup({ ...args, agentId: "agent-abc" }),
    ).rejects.toThrow("Invalid external coding agent ID");
  });

  test("wraps a failed OpenCode resume as a readable error", async () => {
    await expect(
      spawnExternalCodingAgentFollowup(args, {
        sendOpenCodeMessage: async () => {
          throw new Error("session not found");
        },
      }),
    ).rejects.toThrow(
      "OpenCode follow-up for opencode_ses_abc failed: session not found",
    );
  });

  test("rejects an incomplete new-turn receipt", async () => {
    await expect(
      spawnExternalCodingAgentFollowup(args, {
        sendOpenCodeMessage: async (options) => ({
          mode: "new_turn",
          sessionId: options.sessionId,
        }),
      }),
    ).rejects.toThrow("incomplete new-turn receipt");
  });
});
