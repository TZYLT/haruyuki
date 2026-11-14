/**
 * The workflow engine: parses the meta block, builds the script-facing hooks
 * (agent / decide / tools / parallel / pipeline / phase / log / args), executes
 * the script body inside a node:vm context, and appends every subagent outcome
 * to the run's journal.
 *
 * The same machinery runs tool scripts (`executeToolScript`): a script whose
 * only globals are `tools` (call / list / describe), `log`, a `console` that
 * forwards into that same log channel, and `args`. It exposes no
 * orchestration hook, so nothing can spawn a subagent from it, and its tool
 * calls are counted against a much smaller lifetime cap.
 *
 * The engine is deliberately small: it schedules calls to the injected
 * spawner and nothing else. Everything a subagent does happens in the
 * spawner (sdk-spawner.ts in production); which tools exist is decided by the
 * injected `callTool` / `listTools` (script-tool-scope.ts in production).
 *
 * The vm context gives the script a clean global scope with only the hooks
 * in it. It is not a security boundary: the hooks are host-realm functions,
 * so a script can reach the host through them (node:vm documents this). The
 * script runs with the CLI's own privileges, like the Bash tool; the
 * approval prompt shows its source so the user approves what actually runs.
 */

import vm from "node:vm";
import { submitWorkflowDecision } from "./decide.ts";
import { appendJournalEntry } from "./journal.ts";
import { parseWorkflowMeta, stripMetaExport } from "./meta.ts";
import type {
  AgentCallOptions,
  RunToolScriptOptions,
  RunWorkflowOptions,
  SubagentSpawner,
  WorkflowExecutionResult,
  WorkflowMeta,
  WorkflowProgressEvent,
  WorkflowToolCaller,
  WorkflowToolInfo,
  WorkflowToolResult,
} from "./types.ts";

export const DEFAULT_MAX_CONCURRENT = 16;
const DEFAULT_MAX_TOTAL_AGENTS = 1000;
const DEFAULT_MAX_TOTAL_DECISIONS = 1000;
const MAX_ITEMS_PER_HELPER = 4096;
/** Lifetime tool-call cap for a tool script (runaway-loop backstop). */
export const DEFAULT_MAX_TOOL_CALLS = 200;

/** Text parts of a tool result, or null when it carries anything else. */
function textPartsOf(content: unknown): string | null {
  if (!Array.isArray(content) || content.length === 0) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (
      !part ||
      typeof part !== "object" ||
      (part as { type?: unknown }).type !== "text" ||
      typeof (part as { text?: unknown }).text !== "string"
    ) {
      return null;
    }
    parts.push((part as { text: string }).text);
  }
  return parts.join("\n");
}

/**
 * A tool call resolves to its text when it is all text (the common case for a
 * built-in), and to the raw result otherwise. An errored call throws so a
 * script cannot mistake a failure for data.
 */
function unwrapToolResult(toolName: string, result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const record = result as { content?: unknown; isError?: unknown };
  const text = textPartsOf(record.content);
  if (record.isError === true) {
    throw new Error(
      `${toolName} failed: ${(text ?? "the tool returned an error").slice(0, 2000)}`,
    );
  }
  return text ?? result;
}

/**
 * Run-level usage ledger: the numbers a workflow reports and a budget check
 * reads. `totalCostUsd` sums priced spend; `unpriced` records that some spend
 * in the run carried no price, which makes that sum a lower bound.
 */
export interface UsageLedger {
  /** Subagent plus decision API tokens across the run. */
  totalTokens: number;
  /** Priced spend across the run, in USD. */
  totalCostUsd: number;
  /**
   * Sticky: once any spend in the run carried no price, no consumer may read
   * `totalCostUsd` as the whole bill.
   */
  unpriced: boolean;
}

/** One usage observation folded into the ledger. */
export interface UsageDelta {
  /** Tokens this observation consumed, if measured. */
  totalTokens?: number;
  /**
   * Priced cost this observation reported, in USD. Both sources are treated
   * as USD: the Agent SDK's `totalCostUsd`, and the decisions API's
   * `usage.cost`, which this fork assumes is quoted in the same unit. That
   * assumption is the one D-15's `maxCostUsd` inherits.
   */
  costUsd?: number;
  /** Set when this observation's spend had no price (unknown, not free). */
  unpriced?: boolean;
}

export function createUsageLedger(): UsageLedger {
  return { totalTokens: 0, totalCostUsd: 0, unpriced: false };
}

/**
 * Fold one observation into the ledger. Pure: the caller decides who owns the
 * returned state. Costs are summed as floats, so a comparison against a budget
 * must tolerate float error (0.1 + 0.2 is not 0.3 exactly).
 */
export function applyUsage(
  ledger: UsageLedger,
  delta: UsageDelta,
): UsageLedger {
  return {
    totalTokens: ledger.totalTokens + (delta.totalTokens ?? 0),
    totalCostUsd: ledger.totalCostUsd + (delta.costUsd ?? 0),
    unpriced: ledger.unpriced || delta.unpriced === true,
  };
}

/**
 * Float tolerance for the budget comparison. Costs are summed as floats, so a
 * run that lands exactly on its cap (0.1 + 0.2 against a 0.3 budget) must not
 * be reported as over it.
 */
const BUDGET_EPSILON = 1e-9;

/** 0.06 → "$0.06", 0.5 → "$0.50"; sub-cent values keep up to six decimals. */
function formatUsd(value: number): string {
  const text =
    Math.abs(value) >= 0.01
      ? value.toFixed(2)
      : Number(value.toFixed(6)).toString();
  return `$${text}`;
}

/**
 * Raised (never returned) when a run crosses `maxCostUsd`. Carries both
 * numbers so a caller or a log can report the overrun without re-parsing the
 * message, which is kept stable for tests and notifications:
 * `Workflow budget exceeded: $0.06 of $0.05`.
 */
export class WorkflowBudgetExceededError extends Error {
  readonly maxCostUsd: number;
  readonly totalCostUsd: number;

  constructor(maxCostUsd: number, totalCostUsd: number) {
    super(
      `Workflow budget exceeded: ${formatUsd(totalCostUsd)} of ${formatUsd(maxCostUsd)}`,
    );
    this.name = "WorkflowBudgetExceededError";
    this.maxCostUsd = maxCostUsd;
    this.totalCostUsd = totalCostUsd;
  }
}

/** The slice of an invoking script tool scope a workflow binds into a script. */
export interface WorkflowToolScope {
  listTools(): WorkflowToolInfo[];
  callTool(name: string, args?: unknown): Promise<WorkflowToolResult>;
}

/** What the engine needs to expose a workflow script's `tools` global. */
export interface WorkflowToolBindings {
  callTool: WorkflowToolCaller;
  listTools: () => WorkflowToolInfo[];
  builtinToolNames: string[];
}

/**
 * Builds the `tools` bindings from a caller-declared allowlist over the
 * invoking turn's scope. The allowlist is the whole permission surface the
 * script author chose: `tools.list()` shows only listed tools, the direct
 * `tools.<Name>(args)` shape exists only for them, and `tools.call()` rejects
 * every other name (the engine's `tools.call` passes straight through to
 * `callTool`, so the filter has to live here).
 *
 * An empty allowlist yields no bindings at all — the script then has no
 * `tools` global, matching "omit `tools` = no tools".
 */
export function createWorkflowToolBindings(
  scope: WorkflowToolScope,
  allowlist: readonly string[],
): { bindings?: WorkflowToolBindings; unknown: string[] } {
  const visible = new Map(scope.listTools().map((tool) => [tool.name, tool]));
  const names: string[] = [];
  const unknown: string[] = [];
  for (const requested of allowlist) {
    if (names.includes(requested) || unknown.includes(requested)) continue;
    if (visible.has(requested)) names.push(requested);
    else unknown.push(requested);
  }
  if (names.length === 0) return { unknown };
  const allowed = new Set(names);
  return {
    unknown,
    bindings: {
      callTool: async (toolName, toolArgs) => {
        if (!allowed.has(toolName)) {
          throw new Error(
            `Tool ${toolName} is not in this workflow's tools allowlist; allowed: ${names.join(", ")}.`,
          );
        }
        return scope.callTool(toolName, toolArgs);
      },
      listTools: () =>
        names.map((name) => {
          const info = visible.get(name);
          return { name, description: info?.description ?? "" };
        }),
      builtinToolNames: [...names],
    },
  };
}

class Semaphore {
  private available: number;
  private waiters: Array<() => void> = [];

  constructor(slots: number) {
    this.available = Math.max(1, slots);
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.available++;
  }
}

function defaultLabel(prompt: string): string {
  const oneLine = prompt.replace(/\s+/g, " ").trim();
  return oneLine.length <= 48 ? oneLine : `${oneLine.slice(0, 45)}...`;
}

export async function executeWorkflow(
  spawner: SubagentSpawner,
  options: RunWorkflowOptions,
): Promise<WorkflowExecutionResult> {
  const meta = parseWorkflowMeta(options.script);
  return executeScript(spawner, options, meta);
}

/**
 * Runs a tool script: the same tool bindings and call limits as a workflow
 * run, without the meta block or any orchestration global. Unlike
 * `executeWorkflow`, this needs no subagent spawner: `agent`, `decide`,
 * `parallel`, `pipeline` and `phase` are not defined in its vm context.
 */
export async function executeToolScript(
  options: RunToolScriptOptions & {
    /**
     * Extra script globals, e.g. Monitor's `emit` and `sleep`. Spread after the
     * built-ins, so an injected name wins over `tools`, `log`, `console` and
     * `args`. Scripts that pass none behave exactly as before.
     */
    globals?: Record<string, unknown>;
  },
): Promise<unknown> {
  const run = await executeScript(
    undefined,
    options,
    { name: "tool-script", description: "Combine tools with JavaScript" },
    options.globals,
  );
  return run.result;
}

async function executeScript(
  spawner: SubagentSpawner | undefined,
  options: RunWorkflowOptions,
  meta: WorkflowMeta,
  extraGlobals?: Record<string, unknown>,
): Promise<WorkflowExecutionResult> {
  // Two stop sources share one signal: the caller's abort, and the engine's
  // hard stop when this run crosses maxCostUsd. Combined with AbortSignal.any
  // so there is no forwarding listener to leak on a parse error.
  const budgetController = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, budgetController.signal])
    : budgetController.signal;
  // Only a finite positive cap is a budget; the tool schema rejects the rest,
  // and `0`/absent means "no budget" at the engine seam too.
  const maxCostUsd =
    typeof options.maxCostUsd === "number" &&
    Number.isFinite(options.maxCostUsd) &&
    options.maxCostUsd > 0
      ? options.maxCostUsd
      : undefined;
  // Set exactly when this run is stopped by its budget, so every later abort
  // check reports the budget error instead of the generic abort.
  let budgetExceeded: WorkflowBudgetExceededError | undefined;
  const abortError = (): Error =>
    budgetExceeded ?? new Error("Workflow aborted.");
  // Progress stops once the run has settled, not at abort: an interrupted
  // subagent still reports its outcome (and tokens) while the run drains.
  let settled = false;
  const emit = (event: WorkflowProgressEvent) => {
    if (!settled) options.onProgress?.(event);
  };
  // Every agent() call, awaited by the script or not. The run does not
  // settle until all of them have, so a completion never precedes a worker.
  const inFlight = new Set<Promise<unknown>>();
  const maxTotalAgents = options.maxTotalAgents ?? DEFAULT_MAX_TOTAL_AGENTS;
  const maxTotalDecisions =
    options.maxTotalDecisions ?? DEFAULT_MAX_TOTAL_DECISIONS;
  const semaphore = new Semaphore(
    options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
  );

  let currentPhase: string | null = null;
  let callCounter = 0;
  let decisionCounter = 0;
  let agentsSpawned = 0;
  // One ledger for the whole run: subagent and decide() usage both fold in.
  let usage = createUsageLedger();
  /** Cost fields for a progress event: run cumulative priced spend, if any. */
  const costProgress = (): { totalCostUsd?: number } =>
    usage.totalCostUsd > 0 ? { totalCostUsd: usage.totalCostUsd } : {};

  // One warning per run, not per unpriced observation: the first unpriced
  // spend already proves the ledger cannot be checked as a full bill.
  let budgetWarned = false;

  /**
   * Runs after every usage update. A priced run that exceeds its cap is
   * stopped: the budget is journaled, the run's signal is aborted (which
   * interrupts in-flight subagents), and `budgetExceeded` makes every later
   * abort check throw the budget error. An `unpriced` run is never stopped —
   * `totalCostUsd` is a lower bound there, so the engine only records a
   * warning line and leaves the run alone.
   */
  function checkBudget(): void {
    if (maxCostUsd === undefined || budgetExceeded) return;
    if (usage.unpriced) {
      if (budgetWarned) return;
      budgetWarned = true;
      const message = `Workflow budget not enforced: this run has unpriced spend, so ${formatUsd(usage.totalCostUsd)} is a lower bound against a ${formatUsd(maxCostUsd)} budget.`;
      emit({ kind: "log", message });
      if (options.journalPath) {
        appendJournalEntry(options.journalPath, {
          kind: "budget_warning",
          maxCostUsd,
          totalCostUsd: usage.totalCostUsd,
          unpriced: true,
        });
      }
      return;
    }
    if (usage.totalCostUsd <= maxCostUsd + BUDGET_EPSILON) return;
    budgetExceeded = new WorkflowBudgetExceededError(
      maxCostUsd,
      usage.totalCostUsd,
    );
    if (options.journalPath) {
      appendJournalEntry(options.journalPath, {
        kind: "budget",
        maxCostUsd,
        totalCostUsd: usage.totalCostUsd,
        unpriced: false,
      });
    }
    // Abort only now, after the entry is durable: the race that settles the
    // run rejects with this same error.
    budgetController.abort(budgetExceeded);
  }

  // Tool scripts get a much lower cap than a workflow run: a script that
  // loops on a tool must stop before it becomes a billable runaway.
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  let toolCallCounter = 0;

  function trackCall<T>(pending: Promise<T>): Promise<T> {
    // Scripts can forget to await a call; that must not surface as an
    // unhandled rejection. Awaiting it still observes the original error.
    void pending.catch(() => {});
    inFlight.add(pending);
    void pending.finally(() => inFlight.delete(pending)).catch(() => {});
    return pending;
  }

  function agent(prompt: unknown, callOptions?: unknown): Promise<unknown> {
    return trackCall(callAgent(prompt, callOptions));
  }

  function decide(
    state: unknown,
    questions: unknown,
    callOptions?: unknown,
  ): Promise<unknown> {
    return trackCall(callDecision(state, questions, callOptions));
  }

  async function callDecision(
    state: unknown,
    questions: unknown,
    callOptions?: unknown,
  ): Promise<unknown> {
    if (signal.aborted) throw abortError();
    if (decisionCounter >= maxTotalDecisions) {
      throw new Error(`Lifetime decision cap of ${maxTotalDecisions} reached.`);
    }
    if (
      callOptions !== undefined &&
      (!callOptions ||
        typeof callOptions !== "object" ||
        Array.isArray(callOptions))
    ) {
      throw new Error("decide() options must be an object.");
    }
    decisionCounter++;
    await semaphore.acquire();
    try {
      if (signal.aborted) throw abortError();
      return await submitWorkflowDecision(
        {
          ...(callOptions as Record<string, unknown> | undefined),
          state,
          questions,
        },
        signal,
        (result) => {
          // decide() is a workflow primitive, and the decisions API prices it
          // on every call, so its usage folds into the same ledger as a
          // subagent's. Only a missing price counts as unknown spend.
          usage = applyUsage(usage, {
            totalTokens: result.totalTokens,
            costUsd: result.cost,
          });
          emit({
            kind: "decision_usage",
            totalTokens: result.totalTokens,
            ...costProgress(),
          });
          if (options.journalPath) {
            appendJournalEntry(options.journalPath, {
              kind: "decision",
              ...result,
            });
          }
          // A decision is billed like a subagent, so it can cross the cap too.
          checkBudget();
        },
      );
    } finally {
      semaphore.release();
    }
  }

  async function callAgent(
    prompt: unknown,
    callOptions?: unknown,
  ): Promise<unknown> {
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new Error("agent() requires a non-empty prompt string.");
    }
    if (signal.aborted) throw abortError();
    if (callCounter >= maxTotalAgents) {
      throw new Error(`Lifetime agent cap of ${maxTotalAgents} reached.`);
    }
    if (
      callOptions !== undefined &&
      (!callOptions ||
        typeof callOptions !== "object" ||
        Array.isArray(callOptions))
    ) {
      throw new Error("agent() options must be an object.");
    }
    const opts: AgentCallOptions = { ...(callOptions as AgentCallOptions) };
    if (
      opts.conversationId !== undefined &&
      (typeof opts.conversationId !== "string" ||
        !/^(?:conv-|local-conv-)[A-Za-z0-9_-]+$/.test(opts.conversationId))
    ) {
      throw new Error(
        "agent() conversationId must be a conv-... or local-conv-... ID.",
      );
    }
    if (
      opts.maxToolCalls !== undefined &&
      (!Number.isSafeInteger(opts.maxToolCalls) || opts.maxToolCalls <= 0)
    ) {
      throw new Error("agent() maxToolCalls must be a positive safe integer.");
    }
    const callIndex = callCounter++;
    const label = opts.label ?? defaultLabel(prompt);
    const phase = opts.phase ?? currentPhase;

    emit({ kind: "agent", callIndex, label, phase, status: "queued" });
    await semaphore.acquire();
    try {
      if (signal.aborted) throw abortError();
      emit({ kind: "agent", callIndex, label, phase, status: "running" });
      agentsSpawned++;
      // A tool script has no orchestration globals, so this is a backstop for
      // the type narrowing rather than a reachable script path.
      if (!spawner) {
        throw new Error("Subagents are unavailable in tool scripts.");
      }
      const outcome = await spawner(
        { prompt, options: opts, callIndex },
        signal,
        {
          onStarted: (conversationId) => {
            if (options.journalPath) {
              appendJournalEntry(options.journalPath, {
                kind: "agent_started",
                callIndex,
                conversationId,
              });
            }
          },
          // Live usage so status rows can show tokens before the agent ends.
          onUsage: (totalTokens) =>
            emit({
              kind: "agent",
              callIndex,
              label,
              phase,
              status: "running",
              totalTokens,
            }),
        },
      );
      // Account for the outcome even when the run was aborted meanwhile: the
      // spawner returns what the interrupted subagent had already consumed.
      usage = applyUsage(usage, {
        totalTokens: outcome.totalTokens,
        costUsd: outcome.totalCostUsd,
        unpriced: outcome.unpriced,
      });
      if (options.journalPath) {
        appendJournalEntry(options.journalPath, {
          callIndex,
          label,
          prompt,
          ...(opts.conversationId
            ? { resumedConversationId: opts.conversationId }
            : {}),
          ...(typeof outcome.totalCostUsd === "number"
            ? { costUsd: outcome.totalCostUsd }
            : {}),
          outcome,
        });
      }
      emit({
        kind: "agent",
        callIndex,
        label,
        phase,
        status: outcome.failed ? "error" : "done",
        detail: outcome.error,
        durationMs: outcome.durationMs,
        totalTokens: outcome.totalTokens,
        ...costProgress(),
      });
      // Fold, journal and report first, then check: the entry that crossed the
      // cap is visible before the run is stopped.
      checkBudget();
      if (signal.aborted) throw abortError();
      return outcome.failed ? null : outcome.value;
    } finally {
      semaphore.release();
    }
  }

  async function parallel(thunks: unknown): Promise<unknown[]> {
    if (!Array.isArray(thunks)) {
      throw new Error("parallel() takes an array of zero-arg functions.");
    }
    if (thunks.length > MAX_ITEMS_PER_HELPER) {
      throw new Error(
        `parallel() accepts at most ${MAX_ITEMS_PER_HELPER} items, got ${thunks.length}.`,
      );
    }
    return Promise.all(
      thunks.map(async (thunk) => {
        if (typeof thunk !== "function") return null;
        try {
          return await thunk();
        } catch {
          return null;
        }
      }),
    );
  }

  async function pipeline(
    items: unknown,
    ...stages: unknown[]
  ): Promise<unknown[]> {
    if (!Array.isArray(items)) {
      throw new Error(
        "pipeline() takes an array of items followed by stage functions.",
      );
    }
    if (items.length > MAX_ITEMS_PER_HELPER) {
      throw new Error(
        `pipeline() accepts at most ${MAX_ITEMS_PER_HELPER} items, got ${items.length}.`,
      );
    }
    type StageFn = (prev: unknown, item: unknown, index: number) => unknown;
    const stageFns = stages.filter(
      (s): s is StageFn => typeof s === "function",
    );
    // No barrier between stages: each item flows through its whole chain
    // independently, so item A can be in stage 3 while item B is in stage 1.
    return Promise.all(
      items.map(async (item, index) => {
        let value: unknown = item;
        for (const stage of stageFns) {
          try {
            value = await stage(value, item, index);
          } catch {
            return null;
          }
        }
        return value;
      }),
    );
  }

  function phase(title: unknown): void {
    if (typeof title !== "string" || !title) {
      throw new Error("phase() requires a title string.");
    }
    currentPhase = title;
    emit({ kind: "phase", title });
  }

  function log(message: unknown): void {
    emit({ kind: "log", message: String(message) });
  }

  // `tools`: the only way a script reaches a tool. Together with `log`,
  // `console` and `args` it makes up the whole tool-script global scope. Two
  // call shapes share the object: `tools.call(name, args)` plus
  // `tools.list()` / `tools.describe(name)` for discovery, and
  // `tools.<Name>(args)` for a name the caller declared in
  // `builtinToolNames`. An undeclared name is undefined, so a script cannot
  // reach a tool the invoking scope did not list.
  const callableToolNames = new Set(options.builtinToolNames ?? []);

  async function listTools(): Promise<WorkflowToolInfo[]> {
    return [...(options.listTools?.() ?? [])].map(({ name, description }) => ({
      name,
      description,
    }));
  }

  async function describeTool(
    name: unknown,
  ): Promise<WorkflowToolInfo | undefined> {
    if (typeof name !== "string" || !name) {
      throw new Error("tools.describe() requires a tool name string.");
    }
    return (await listTools()).find((tool) => tool.name === name);
  }

  async function callTool(
    toolName: unknown,
    toolArgs?: unknown,
  ): Promise<unknown> {
    if (typeof toolName !== "string" || !toolName) {
      throw new Error("tools.call() requires a tool name string.");
    }
    const call = options.callTool;
    if (!call) {
      throw new Error("tools are unavailable: no invoking tool scope.");
    }
    if (
      toolArgs !== undefined &&
      (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs))
    ) {
      throw new Error(`tools.call(${toolName}) arguments must be an object.`);
    }
    if (signal.aborted) throw abortError();
    if (toolCallCounter >= maxToolCalls) {
      throw new Error(
        `Lifetime tool call cap of ${maxToolCalls} reached (${toolCallCounter} tool calls already made).`,
      );
    }
    toolCallCounter++;
    await semaphore.acquire();
    try {
      if (signal.aborted) throw abortError();
      return unwrapToolResult(toolName, await call(toolName, toolArgs ?? {}));
    } finally {
      semaphore.release();
    }
  }

  const tools = new Proxy(Object.freeze({}), {
    get: (_target, name) => {
      // Both call shapes go through trackCall: a script that forgets to await
      // a tool call must still keep the run open until it settles, exactly
      // like an un-awaited agent() call.
      if (name === "call") {
        return (toolName: unknown, toolArgs?: unknown) =>
          trackCall(callTool(toolName, toolArgs));
      }
      if (name === "list") return listTools;
      if (name === "describe") return describeTool;
      return typeof name === "string" && callableToolNames.has(name)
        ? (toolArgs?: unknown) => trackCall(callTool(name, toolArgs))
        : undefined;
    },
  });

  // A workflow script gets `tools` only when the caller wired a tool scope
  // (`callTool`); omitting the tool allowlist must leave the global absent
  // rather than present-but-useless. A tool script always gets it — that is
  // its whole purpose.
  const toolsVisible = !spawner || options.callTool !== undefined;
  const context = vm.createContext({
    ...(toolsVisible ? { tools } : {}),
    log,
    ...(spawner ? { agent, decide, parallel, pipeline, phase } : {}),
    // One log sink for both script kinds and both runtimes: Bun hands a vm
    // context a host `console` (Node does not), so without this the same
    // script would write to host output on Bun and throw on Node.
    console: { log, info: log, warn: log, error: log },
    args: options.args,
    // Last, so a caller-injected global wins over the built-in names above.
    ...extraGlobals,
  });
  const wrapped = `(async () => { "use strict";\n${stripMetaExport(options.script)}\n})()`;
  const parseError = (error: unknown) =>
    new Error(
      `${spawner ? "Workflow" : "Tool"} script failed to parse (scripts are plain JavaScript, not TypeScript): ${String(error)}`,
    );
  let script: vm.Script;
  try {
    script = new vm.Script(wrapped, {
      filename: `${meta.name}.${spawner ? "workflow" : "script"}.js`,
    });
  } catch (error) {
    throw parseError(error);
  }

  let pending: Promise<unknown>;
  try {
    // Node reports syntax errors at construction; Bun compiles lazily, so
    // they can surface here instead.
    pending = script.runInContext(context) as Promise<unknown>;
  } catch (error) {
    if ((error as { name?: string }).name === "SyntaxError") {
      throw parseError(error);
    }
    throw error;
  }

  const abortRun = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(abortError());
    signal.addEventListener("abort", () => reject(abortError()), {
      once: true,
    });
  });
  void abortRun.catch(() => {});
  // Whether the script returned, threw, or was aborted, wait for every
  // launched subagent to report back before settling. Aborted ones return
  // promptly because the spawner honors the signal.
  const drain = async () => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  };
  try {
    const result = await Promise.race([pending, abortRun]);
    await drain();
    return {
      meta,
      result,
      agentsSpawned,
      totalTokens: usage.totalTokens,
      totalCostUsd: usage.totalCostUsd,
      unpriced: usage.unpriced,
    };
  } catch (error) {
    await drain();
    throw error;
  } finally {
    settled = true;
  }
}
