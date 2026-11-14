import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { buildParentMemoryNote } from "@/agent/parent-memory-note";
import type { SubagentConfig, SubagentResult } from "@/agent/subagents";
import { spawnSubagentProcess } from "@/agent/subagents/subagent-process";
import {
  buildMcpServersReminderText,
  listMcpServersForAgent,
} from "@/reminders/engine";
import { createSharedReminderState } from "@/reminders/state";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { runClaudeTurn } from "./claude-stream-session";
import { runCodexTurn } from "./codex-app-server";
import {
  createExternalTaskEventListeners,
  type ExternalWorkerListeners,
} from "./external-tool-call";
import {
  captureNativeSession,
  type NativeSessionSource,
  rememberNativeSession,
  reportNativeSessionCaptureFailure,
} from "./native-session-capture";
import { runOpenCodeTurn } from "./opencode-session";

export const EXTERNAL_CODING_AGENT_TYPES = [
  "claude-code",
  "codex",
  "opencode",
] as const;
export type ExternalCodingAgentType =
  (typeof EXTERNAL_CODING_AGENT_TYPES)[number];

export interface ExternalCodingAgentMcpOptions {
  inherit: boolean;
  servers?: string[];
}

export interface ExternalCodingAgentMcpEntry {
  name: string;
  toolCount: number | null;
}

export interface ExternalCodingAgentRunOptions {
  type: ExternalCodingAgentType;
  prompt: string;
  /**
   * The external CLI's own model selector (`claude --model <value>`), never a
   * haruyuki model handle. Haruyuki subagents have no model parameter of their own;
   * this exists because the spawned program is a different product with its own
   * model catalogue.
   */
  model?: string;
  parentAgentId: string;
  parentConversationId?: string;
  resumeSessionId?: string;
  cwd?: string;
  mcpReminder?: string;
  /**
   * Parent-memory pointer to merge into the external CLI's system prompt.
   * Defaults to `buildParentMemoryNote(parentAgentId)` — resolved lazily so a
   * caller that already built the note can pass it through unchanged.
   */
  parentMemoryNote?: string;
  signal?: AbortSignal;
  onStarted?: (agentId: string) => void;
  /**
   * Task output file: when set, the worker's tool calls, tool results and
   * text are appended to its `.jsonl` event sidecar.
   */
  outputFile?: string;
  /** Explicit progress hooks; overrides the task-event listeners. */
  listeners?: ExternalWorkerListeners;
}

export interface ExternalCodingAgentCommand {
  executable: string;
  args: string[];
  stdin?: string;
}

export function createExternalCodingAgentConfig(
  type: ExternalCodingAgentType,
): SubagentConfig {
  return {
    name: type,
    description: "External coding agent",
    systemPrompt: "",
    allowedTools: "all",
    skills: [],
    fork: false,
    launchProfile: "default",
  };
}

export interface ExternalCodingAgentProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface ExternalCodingAgentDependencies {
  runClaudeTurn?: typeof runClaudeTurn;
  runCodexTurn?: typeof runCodexTurn;
  runOpenCodeTurn?: typeof runOpenCodeTurn;
  runProcess?: (
    command: ExternalCodingAgentCommand,
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      signal?: AbortSignal;
    },
  ) => Promise<ExternalCodingAgentProcessResult>;
  runPreflight?: (
    executable: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ) => Promise<ExternalCodingAgentProcessResult>;
  env?: NodeJS.ProcessEnv;
}

export function isExternalCodingAgentType(
  value: string,
): value is ExternalCodingAgentType {
  return (EXTERNAL_CODING_AGENT_TYPES as readonly string[]).includes(value);
}

const EXTERNAL_AGENT_ID_PREFIXES: Record<ExternalCodingAgentType, string> = {
  "claude-code": "claude_",
  codex: "codex_",
  opencode: "opencode_",
};
const NATIVE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** OpenCode's own session IDs, e.g. `ses_abc123` (not a UUID). */
const OPENCODE_SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;

/**
 * Native transcript source for each worker. Capture only reads a file when the
 * worker writes one (see `findNativeSessionPath`); OpenCode keeps its sessions
 * in its own store, so its entry resolves to nothing today.
 */
export const NATIVE_SESSION_SOURCES: Record<
  ExternalCodingAgentType,
  NativeSessionSource
> = {
  "claude-code": "claude_code",
  codex: "codex",
  opencode: "opencode",
};

export function formatExternalCodingAgentId(
  type: ExternalCodingAgentType,
  sessionId: string,
): string {
  return `${EXTERNAL_AGENT_ID_PREFIXES[type]}${sessionId}`;
}

export function parseExternalCodingAgentId(
  agentId: string | undefined,
): { type: ExternalCodingAgentType; sessionId: string } | null {
  if (!agentId) return null;
  for (const type of EXTERNAL_CODING_AGENT_TYPES) {
    const prefix = EXTERNAL_AGENT_ID_PREFIXES[type];
    if (agentId.startsWith(prefix)) {
      const sessionId = agentId.slice(prefix.length);
      const pattern =
        type === "opencode"
          ? OPENCODE_SESSION_ID_PATTERN
          : NATIVE_SESSION_ID_PATTERN;
      if (pattern.test(sessionId)) {
        return { type, sessionId };
      }
    }
  }
  return null;
}

export function validateExternalCodingAgentMcpOptions(
  mcp: ExternalCodingAgentMcpOptions | undefined,
): string | null {
  if (!mcp) return null;
  if (typeof mcp.inherit !== "boolean") return "mcp.inherit must be a boolean";
  if (mcp.servers !== undefined) {
    if (
      !Array.isArray(mcp.servers) ||
      mcp.servers.some(
        (server) => typeof server !== "string" || server.trim().length === 0,
      )
    ) {
      return "mcp.servers must contain only non-empty server names";
    }
    if (!mcp.inherit) {
      return "mcp.servers requires mcp.inherit to be true";
    }
  }
  return null;
}

export function selectExternalCodingAgentMcpEntries(
  inventory: ExternalCodingAgentMcpEntry[],
  requestedServers?: string[],
): ExternalCodingAgentMcpEntry[] {
  const byName = new Map(inventory.map((entry) => [entry.name, entry]));
  if (!requestedServers) return [...byName.values()];
  const uniqueRequested = [...new Set(requestedServers)];
  const missing = uniqueRequested.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Requested MCP ${missing.length === 1 ? "server is" : "servers are"} not available to the parent agent: ${missing.join(", ")}`,
    );
  }
  return uniqueRequested.map(
    (name) => byName.get(name) as ExternalCodingAgentMcpEntry,
  );
}

export function buildExternalCodingAgentMcpReminder(
  entries: ExternalCodingAgentMcpEntry[],
): string {
  return buildMcpServersReminderText(entries);
}

/**
 * Resolve the parent agent's MCP servers into the discovery reminder passed to
 * an external coding agent. Returns undefined when inheritance is not
 * requested; throws when the inventory cannot be read.
 */
export async function resolveExternalCodingAgentMcpReminder(
  parentAgentId: string,
  mcp: ExternalCodingAgentMcpOptions | undefined,
): Promise<string | undefined> {
  if (!mcp?.inherit) return undefined;
  const inventory = await listMcpServersForAgent(
    parentAgentId,
    createSharedReminderState(),
  );
  return buildExternalCodingAgentMcpReminder(
    selectExternalCodingAgentMcpEntries(inventory, mcp.servers),
  );
}

/**
 * Join system-prompt fragments that must coexist in one slot.
 *
 * Both the MCP inheritance reminder and the parent-memory note are extra
 * developer instructions; neither may replace the other, and a CLI accepts a
 * single appended system prompt. Empty fragments drop out so an absent part
 * cannot leave a dangling separator.
 */
export function mergeSystemPromptParts(
  ...parts: Array<string | undefined>
): string | undefined {
  const merged = parts
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .join("\n\n");
  return merged || undefined;
}

export function buildExternalCodingAgentCommand(
  options: Pick<
    ExternalCodingAgentRunOptions,
    | "type"
    | "prompt"
    | "model"
    | "resumeSessionId"
    | "cwd"
    | "mcpReminder"
    | "parentMemoryNote"
  >,
): ExternalCodingAgentCommand {
  if (options.type === "opencode") {
    // OpenCode is never a one-shot CLI here: D-09a1 spawns and owns the
    // `opencode serve` process, and turns go over its loopback HTTP API.
    throw new Error(
      "opencode runs through the managed OpenCode server, not a CLI command",
    );
  }
  if (options.type === "claude-code") {
    const args = [
      "--print",
      "--verbose",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--permission-mode",
      "acceptEdits",
      "--allowed-tools",
      "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch",
    ];
    if (options.model) args.push("--model", options.model);
    if (options.resumeSessionId) {
      args.push("--resume", options.resumeSessionId);
    }
    const systemPrompt = mergeSystemPromptParts(
      options.parentMemoryNote,
      options.mcpReminder,
    );
    if (systemPrompt) {
      args.push("--append-system-prompt", systemPrompt);
    }
    return { executable: "claude", args, stdin: options.prompt };
  }

  return { executable: "codex", args: ["app-server", "--stdio"] };
}

function normalizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runProcess(
  command: ExternalCodingAgentCommand,
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<ExternalCodingAgentProcessResult> {
  const running = spawnSubagentProcess(
    command.executable,
    command.args,
    options,
  );
  let stdout = "";
  let stderr = "";
  running.process.stdout.setEncoding("utf8");
  running.process.stderr.setEncoding("utf8");
  running.process.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  running.process.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  running.process.stdin.end(command.stdin);
  const result = await running.completion;
  return { exitCode: result.exitCode, stdout, stderr };
}

async function defaultRunPreflight(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ExternalCodingAgentProcessResult> {
  signal?.throwIfAborted();
  const running = spawnSubagentProcess(executable, args, {
    cwd: getCurrentWorkingDirectory(),
    env,
    signal,
  });
  const child = running.process;
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const errorPromise = once(child, "error").then(([error]) => {
    throw error;
  });
  const closePromise = running.completion.then(({ exitCode }) => exitCode);
  try {
    const exitCode = await Promise.race([closePromise, errorPromise]);
    return { exitCode, stdout, stderr };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(
        `Required executable '${executable}' was not found on PATH`,
      );
    }
    throw error;
  }
}

function preflightArgs(type: ExternalCodingAgentType): string[] {
  return type === "claude-code" ? ["auth", "status", "--json"] : ["--version"];
}

function assertPreflightReady(
  type: ExternalCodingAgentType,
  result: ExternalCodingAgentProcessResult,
): void {
  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (type === "claude-code") {
    try {
      const parsed = JSON.parse(result.stdout) as { loggedIn?: unknown };
      if (result.exitCode === 0 && parsed.loggedIn === true) return;
    } catch {
      // Fall through to the concrete status error below.
    }
  } else if (result.exitCode === 0) {
    return;
  }
  throw new Error(
    type === "codex"
      ? `Codex executable is not ready${output ? `: ${output}` : ""}`
      : `${type} authentication is not ready${output ? `: ${output}` : ""}`,
  );
}

export function parseExternalCodingAgentOutput(
  type: ExternalCodingAgentType,
  stdout: string,
): { report: string; sessionId?: string } {
  if (type === "claude-code") {
    const value = JSON.parse(stdout) as Record<string, unknown>;
    if (value.is_error === true) {
      throw new Error(
        typeof value.result === "string" ? value.result : "Claude Code failed",
      );
    }
    return {
      report: typeof value.result === "string" ? value.result : stdout.trim(),
      ...(typeof value.session_id === "string"
        ? { sessionId: value.session_id }
        : {}),
    };
  }

  let report = "";
  let sessionId: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const value = JSON.parse(line) as Record<string, unknown>;
    if (
      value.type === "thread.started" &&
      typeof value.thread_id === "string"
    ) {
      sessionId = value.thread_id;
    }
    if (value.type === "item.completed") {
      const item = value.item;
      if (
        item &&
        typeof item === "object" &&
        (item as Record<string, unknown>).type === "agent_message" &&
        typeof (item as Record<string, unknown>).text === "string"
      ) {
        report = (item as Record<string, unknown>).text as string;
      }
    }
  }
  return {
    report: report || stdout.trim(),
    ...(sessionId ? { sessionId } : {}),
  };
}

export async function runExternalCodingAgent(
  options: ExternalCodingAgentRunOptions,
  deps: ExternalCodingAgentDependencies = {},
): Promise<SubagentResult> {
  const startedAt = Date.now();
  const env = {
    ...(deps.env ?? process.env),
    AGENT_ID: options.parentAgentId,
    HARUYUKI_AGENT_ID: options.parentAgentId,
  };
  const cwd = options.cwd ?? getCurrentWorkingDirectory();
  const scope = options.parentConversationId
    ? {
        agentId: options.parentAgentId,
        conversationId: options.parentConversationId,
      }
    : undefined;
  const source = NATIVE_SESSION_SOURCES[options.type];
  // The external CLI is a separate product with its own memory; the only
  // discoverable link to the spawning harness agent is this pointer. It shares
  // the appended-system-prompt slot with the MCP inheritance reminder, so the
  // two are merged rather than one replacing the other.
  const parentMemoryNote =
    options.parentMemoryNote ?? buildParentMemoryNote(options.parentAgentId);
  const systemPromptAddition = mergeSystemPromptParts(
    parentMemoryNote,
    options.mcpReminder,
  );
  // Without an output file there is no event log to append to, so the worker
  // runs exactly as before: no listeners, no recordTaskEvent calls.
  const listeners =
    options.listeners ??
    (options.outputFile
      ? createExternalTaskEventListeners(
          options.outputFile,
          options.parentAgentId,
        )
      : undefined);
  const capture = (result: SubagentResult): SubagentResult => {
    const sessionId = result.runtimeSessionId ?? options.resumeSessionId;
    if (scope && sessionId) {
      void captureNativeSession(source, sessionId, scope, env).catch((error) =>
        reportNativeSessionCaptureFailure(source, sessionId, error),
      );
    }
    return result;
  };
  try {
    options.signal?.throwIfAborted();
  } catch (error) {
    return {
      agentId: options.parentAgentId,
      model: options.model,
      report: "",
      success: false,
      error: normalizeError(error),
      durationMs: Date.now() - startedAt,
    };
  }
  if (options.type === "opencode") {
    // No CLI and no auth probe: the managed server (D-09a1) owns startup, and
    // the turn itself is the only authority on whether OpenCode can answer.
    // OpenCode persists its native session itself, so transcript capture is a
    // no-op for this source until it exposes a tail-able file.
    try {
      return capture(
        await (deps.runOpenCodeTurn ?? runOpenCodeTurn)(
          {
            prompt: options.prompt,
            parentAgentId: options.parentAgentId,
            cwd,
            model: options.model,
            mcpReminder: systemPromptAddition,
            signal: options.signal,
            resumeSessionId: options.resumeSessionId,
            listeners,
            onStarted: (sessionId) =>
              options.onStarted?.(
                formatExternalCodingAgentId("opencode", sessionId),
              ),
          },
          { env },
        ),
      );
    } catch (error) {
      return capture({
        agentId: options.parentAgentId,
        model: options.model,
        report: "",
        success: false,
        error: normalizeError(error),
        durationMs: Date.now() - startedAt,
      });
    }
  }
  if (options.type === "codex") {
    try {
      const preflight = await (deps.runPreflight ?? defaultRunPreflight)(
        "codex",
        preflightArgs("codex"),
        env,
        options.signal,
      );
      assertPreflightReady("codex", preflight);
      // The managed sandbox wrapper authenticates model requests with its
      // sandbox key, not native `codex login`. A real app-server turn is the
      // authority on whether the configured provider can answer.
      return capture(
        await (deps.runCodexTurn ?? runCodexTurn)(
          {
            prompt: options.prompt,
            parentAgentId: options.parentAgentId,
            cwd,
            model: options.model,
            mcpReminder: systemPromptAddition,
            signal: options.signal,
            resumeThreadId: options.resumeSessionId,
            listeners,
            onStarted: (threadId) => {
              if (scope && !options.resumeSessionId)
                rememberNativeSession("codex", threadId, scope);
              options.onStarted?.(
                formatExternalCodingAgentId("codex", threadId),
              );
            },
          },
          { env },
        ),
      );
    } catch (error) {
      return capture({
        agentId: options.parentAgentId,
        model: options.model,
        report: "",
        success: false,
        error: normalizeError(error),
        durationMs: Date.now() - startedAt,
      });
    }
  }
  try {
    const preflight = await (deps.runPreflight ?? defaultRunPreflight)(
      options.type === "claude-code" ? "claude" : "codex",
      preflightArgs(options.type),
      env,
      options.signal,
    );
    assertPreflightReady(options.type, preflight);
    if (options.type === "claude-code" && !deps.runProcess) {
      const sessionId = options.resumeSessionId ?? randomUUID();
      if (scope && !options.resumeSessionId)
        rememberNativeSession("claude_code", sessionId, scope);
      options.onStarted?.(
        formatExternalCodingAgentId("claude-code", sessionId),
      );
      return capture(
        await (deps.runClaudeTurn ?? runClaudeTurn)(
          {
            prompt: options.prompt,
            parentAgentId: options.parentAgentId,
            cwd,
            model: options.model,
            mcpReminder: systemPromptAddition,
            signal: options.signal,
            resumeSessionId: options.resumeSessionId,
            sessionId,
            listeners,
          },
          { env },
        ),
      );
    }
    const result = await (deps.runProcess ?? runProcess)(
      buildExternalCodingAgentCommand({ ...options, cwd, parentMemoryNote }),
      { cwd, env, signal: options.signal },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `${options.type} exited with code ${result.exitCode ?? "unknown"}: ${(result.stderr || result.stdout).trim()}`,
      );
    }
    const parsed = parseExternalCodingAgentOutput(options.type, result.stdout);
    if (!parsed.sessionId) {
      throw new Error(
        `${options.type} completed without a resumable session ID`,
      );
    }
    if (scope && !options.resumeSessionId)
      rememberNativeSession(source, parsed.sessionId, scope);
    return capture({
      agentId: formatExternalCodingAgentId(options.type, parsed.sessionId),
      runtimeSessionId: parsed.sessionId,
      model: options.model,
      report: parsed.report,
      success: true,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    const message = normalizeError(error);
    return capture({
      agentId: options.parentAgentId,
      model: options.model,
      report: "",
      success: false,
      error: message,
      durationMs: Date.now() - startedAt,
    });
  }
}
