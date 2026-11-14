/**
 * Core types for the workflow engine.
 *
 * A workflow is a plain-JavaScript orchestration script that begins with an
 * `export const meta = {...}` pure literal and then drives subagents through
 * the injected hooks: agent(), decide(), parallel(), pipeline(), phase(), log().
 *
 * The Letta Agent SDK surface used here is described structurally; the real
 * SDK is loaded lazily at runtime by sdk-loader.ts (see its header for why
 * the import is dynamic).
 */

/** One phase entry in the workflow meta block. */
export interface WorkflowPhaseMeta {
  title: string;
  detail?: string;
}

/** The `export const meta = {...}` literal at the top of every script. */
export interface WorkflowMeta {
  name: string;
  description: string;
  phases?: WorkflowPhaseMeta[];
}

/** Options accepted by the in-script agent() hook. */
export interface AgentCallOptions {
  /** Continue this existing agent-free worker conversation instead of creating one. */
  conversationId?: string;
  /** Display label for progress output (defaults to a prompt excerpt). */
  label?: string;
  /** Progress group; overrides the current phase() for this call. */
  phase?: string;
  /**
   * Ask the subagent for a JSON value and resolve to the parsed result. No
   * schema is enforced; a reply that is not valid JSON resolves to null.
   */
  json?: boolean;
  /** JSON Schema for a validated result; takes precedence over json. */
  schema?: Record<string, unknown>;
  /** Model handle or alias for this subagent (defaults to the workflow default). */
  model?: string;
  /** Reasoning effort override ("low" | "medium" | "high" | ...). */
  effort?: string;
  /** Tool allowlist override for this subagent session. */
  allowedTools?: string[];
  /** Extra system prompt appended for this subagent. */
  systemPrompt?: string;
  /** Per-call timeout in milliseconds. */
  timeoutMs?: number;
  /** Maximum unique tool calls for this subagent. Default 1000. */
  maxToolCalls?: number;
}

/** A single request to run one subagent, produced by the agent() hook. */
export interface SubagentRequest {
  prompt: string;
  options: AgentCallOptions;
  /** Sequential id assigned in call order. */
  callIndex: number;
}

/** Outcome of one subagent run. */
export interface SubagentOutcome {
  /** Persisted ephemeral conversation, when one was created. */
  conversationId?: string;
  /** Final text, or the parsed value when `json` was requested. */
  value: unknown;
  /** True when the subagent failed terminally (value is null). */
  failed: boolean;
  /** Optional failure detail for the journal / progress display. */
  error?: string;
  durationMs?: number;
  /** Total tokens consumed by the subagent session (prompt + completion). */
  totalTokens?: number;
  /**
   * Priced cost the Agent SDK reported for this subagent session (USD), when
   * it reported one. Absent is "no price observed", never "free".
   */
  totalCostUsd?: number;
  /**
   * True when this session burned usage that carried no price (a turn whose
   * result message omitted `totalCostUsd`, or a stopped turn that never got
   * one). `totalCostUsd` is then a lower bound, not the whole bill.
   */
  unpriced?: boolean;
}

/** Live signals a spawner may report while a subagent runs. */
export interface SubagentSpawnHooks {
  /** Worker ID once the SDK initializes, before the turn completes. */
  onStarted?: (conversationId: string) => void;
  /** Tokens consumed so far by this subagent (cumulative, per model step). */
  onUsage?: (totalTokens: number) => void;
}

/**
 * Runs one subagent. The SDK-backed implementation lives in sdk-spawner.ts;
 * tests inject fakes.
 */
export type SubagentSpawner = (
  request: SubagentRequest,
  signal: AbortSignal,
  hooks?: SubagentSpawnHooks,
) => Promise<SubagentOutcome>;

/** Progress events emitted while a workflow runs. */
export type WorkflowProgressEvent =
  | { kind: "phase"; title: string }
  | { kind: "log"; message: string }
  | {
      kind: "decision_usage";
      totalTokens: number;
      /**
       * Run cumulative priced cost (USD) at the time of the event; omitted
       * until the run has priced spend. `totalTokens` stays per-decision.
       */
      totalCostUsd?: number;
    }
  | {
      kind: "agent";
      callIndex: number;
      label: string;
      phase: string | null;
      status: "queued" | "running" | "done" | "error";
      detail?: string;
      durationMs?: number;
      totalTokens?: number;
      /**
       * Run cumulative priced cost (USD) at the time of the event; omitted
       * until the run has priced spend. `totalTokens` stays per-agent.
       */
      totalCostUsd?: number;
    };

/** A tool a script may call, as exposed through the `tools` global. */
export interface WorkflowToolInfo {
  name: string;
  description: string;
}

/** Structured result of a tool call: text content parts plus an error flag. */
export interface WorkflowToolResult {
  content: unknown[];
  isError?: boolean;
}

/**
 * Calls a tool by the name a script uses. Built-ins take their model-facing
 * name; the caller decides how an unknown name is reported.
 */
export type WorkflowToolCaller = (
  toolName: string,
  args: unknown,
) => Promise<unknown>;

export interface RunWorkflowOptions {
  /** The workflow script source (plain JS, starting with the meta literal). */
  script: string;
  /** Value exposed to the script as the `args` global. */
  args?: unknown;
  /** Max concurrently running subagents and decisions. Default 16. */
  maxConcurrent?: number;
  /** Lifetime subagent cap (runaway-loop backstop). Default 1000. */
  maxTotalAgents?: number;
  /** Lifetime decision cap (runaway-loop backstop). Default 1000. */
  maxTotalDecisions?: number;
  /**
   * Hard cap on priced run spend, in USD. Checked after every usage update;
   * the agent that crosses it aborts the run. Absent, 0, or any non-positive /
   * non-finite value means "no budget". Never enforced while the run is
   * `unpriced`: that total is a lower bound, so the engine only warns.
   */
  maxCostUsd?: number;
  /** JSONL file that receives one line per completed subagent call. */
  journalPath?: string;
  /** Abort signal for the whole run. */
  signal?: AbortSignal;
  /** Progress callback. */
  onProgress?: (event: WorkflowProgressEvent) => void;
  /** Backs the `tools` global; injected by the caller (a script scope). */
  callTool?: WorkflowToolCaller;
  /** Tool names exposed on `tools`; any name outside it is `undefined` there. */
  builtinToolNames?: readonly string[];
  /** Lists the callable tools; backs `tools.list()` and `tools.describe()`. */
  listTools?: () => WorkflowToolInfo[];
  /** Lifetime tool-call cap for a tool script (runaway-loop backstop). Default 200. */
  maxToolCalls?: number;
}

/** The options a tool script accepts: the tool-call half of a workflow run. */
export type RunToolScriptOptions = Pick<
  RunWorkflowOptions,
  | "script"
  | "args"
  | "signal"
  | "callTool"
  | "listTools"
  | "builtinToolNames"
  | "onProgress"
  | "maxToolCalls"
>;

export interface WorkflowExecutionResult {
  meta: WorkflowMeta;
  /** The script's return value. */
  result: unknown;
  agentsSpawned: number;
  /** Sum of subagent and decision API token usage across the run. */
  totalTokens: number;
  /**
   * Priced USD cost across the run: the Agent SDK's `totalCostUsd` for
   * subagents plus the decisions API's `usage.cost`, both treated as USD. Read
   * it together with `unpriced`: it is a lower bound when `unpriced` is true.
   */
  totalCostUsd: number;
  /**
   * True when some spend in the run carried no price (a subagent whose result
   * message omitted `totalCostUsd`, or a subagent stopped before its result
   * arrived). Only then may a budget check fall back to `totalTokens`.
   */
  unpriced: boolean;
}

// ── Structural view of the Letta Agent SDK surface the engine touches ──────
// (loaded lazily; see sdk-loader.ts)

export interface SdkStreamMessage {
  type: string;
  conversationId?: string;
  content?: string;
  success?: boolean;
  result?: string;
  error?: string;
  errorCode?: string;
  errorDetail?: string;
  structuredOutput?: unknown;
  durationMs?: number;
  /**
   * Priced cost for the whole turn (USD), present on `type: "result"` messages
   * from SDK releases that report it. Absent means unknown, not zero.
   */
  totalCostUsd?: number;
  /** Raw Letta stream payload for `type: "stream_event"` messages. */
  event?: Record<string, unknown>;
  /** Tool call details for `type: "tool_call"` / `"tool_result"` messages. */
  toolCallId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  /**
   * Raw, possibly-partial argument fragment from the wire. The SDK emits one
   * `tool_call` message per argument delta; concatenating the fragments for a
   * `toolCallId` yields the complete argument JSON.
   */
  rawArguments?: string;
}

export interface SdkQuery extends AsyncIterable<SdkStreamMessage> {
  readonly agentId?: string | null;
  readonly conversationId?: string | null;
  interrupt(): Promise<void>;
  close(): void;
}

export interface SdkClient {
  query(params: { prompt: string; options: Record<string, unknown> }): SdkQuery;
  [Symbol.asyncDispose]?(): Promise<void>;
}
