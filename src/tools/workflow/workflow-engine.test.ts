import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  SubagentOutcome,
  SubagentRequest,
  SubagentSpawner,
  WorkflowProgressEvent,
} from "./types.ts";
import {
  applyUsage,
  createUsageLedger,
  createWorkflowToolBindings,
  executeToolScript,
  executeWorkflow,
  WorkflowBudgetExceededError,
  type WorkflowToolScope,
} from "./workflow-engine.ts";

const META = `export const meta = { name: 'test', description: 'engine test' }\n`;

function echoSpawner(): SubagentSpawner {
  return async (request) => ({
    value: `echo:${request.prompt}`,
    failed: false,
  });
}

describe("executeWorkflow", () => {
  test("runs the script body with hooks and returns its value", async () => {
    const seen: SubagentRequest[] = [];
    const events: WorkflowProgressEvent[] = [];
    const run = await executeWorkflow(
      async (request) => {
        seen.push(request);
        return { value: `echo:${request.prompt}`, failed: false };
      },
      {
        script: `${META}
phase('Work')
log('hello ' + args.who)
const a = await agent('one', { label: 'first', json: false })
const b = await agent('two', { phase: 'Other' })
return [a, b]`,
        args: { who: "world" },
        onProgress: (event) => events.push(event),
      },
    );
    expect(run.result).toEqual(["echo:one", "echo:two"]);
    expect(run.agentsSpawned).toBe(2);
    expect(run.meta.name).toBe("test");
    expect(seen.map((r) => r.callIndex)).toEqual([0, 1]);
    expect(seen[0]?.options).toEqual({ label: "first", json: false });
    expect(events).toContainEqual({ kind: "phase", title: "Work" });
    expect(events).toContainEqual({ kind: "log", message: "hello world" });
    const agentEvents = events.filter((e) => e.kind === "agent");
    expect(agentEvents.map((e) => [e.label, e.phase, e.status])).toEqual([
      ["first", "Work", "queued"],
      ["first", "Work", "running"],
      ["first", "Work", "done"],
      ["two", "Other", "queued"],
      ["two", "Other", "running"],
      ["two", "Other", "done"],
    ]);
  });

  test("relays live usage as running events with cumulative tokens", async () => {
    const events: WorkflowProgressEvent[] = [];
    const spawner: SubagentSpawner = async (_request, _signal, hooks) => {
      hooks?.onUsage?.(500);
      hooks?.onUsage?.(1_200);
      return { value: "ok", failed: false, totalTokens: 1_200 };
    };
    await executeWorkflow(spawner, {
      script: `${META}phase('P'); await agent('x', { label: 'L' })`,
      onProgress: (event) => events.push(event),
    });
    const agentEvents = events.filter((e) => e.kind === "agent");
    expect(agentEvents.map((e) => [e.status, e.totalTokens])).toEqual([
      ["queued", undefined],
      ["running", undefined],
      ["running", 500],
      ["running", 1_200],
      ["done", 1_200],
    ]);
    expect(agentEvents.every((e) => e.label === "L" && e.phase === "P")).toBe(
      true,
    );
  });

  test("a failed subagent resolves to null and reports the error", async () => {
    const events: WorkflowProgressEvent[] = [];
    const run = await executeWorkflow(
      async () => ({ value: null, failed: true, error: "boom" }),
      {
        script: `${META}return await agent('x')`,
        onProgress: (event) => events.push(event),
      },
    );
    expect(run.result).toBeNull();
    expect(events.at(-1)).toMatchObject({ status: "error", detail: "boom" });
  });

  test("pipeline has no barrier between stages", async () => {
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    const spawner: SubagentSpawner = async (request) => {
      order.push(`start:${request.prompt}`);
      await new Promise<void>((resolve) => gates.set(request.prompt, resolve));
      order.push(`end:${request.prompt}`);
      return { value: request.prompt, failed: false };
    };
    const pending = executeWorkflow(spawner, {
      script: `${META}
return await pipeline(['a', 'b'],
  (item) => agent('s1:' + item),
  (prev, item, index) => agent('s2:' + prev + ':' + index))`,
    });
    await Bun.sleep(20);
    // Both stage-1 calls are in flight; finishing only 'a' lets its stage 2
    // start while 'b' is still in stage 1.
    gates.get("s1:a")?.();
    await Bun.sleep(20);
    expect(order).toEqual([
      "start:s1:a",
      "start:s1:b",
      "end:s1:a",
      "start:s2:s1:a:0",
    ]);
    gates.get("s1:b")?.();
    await Bun.sleep(20);
    gates.get("s2:s1:a:0")?.();
    gates.get("s2:s1:b:1")?.();
    const run = await pending;
    expect(run.result).toEqual(["s2:s1:a:0", "s2:s1:b:1"]);
  });

  test("a throwing stage drops its item to null; parallel never rejects", async () => {
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
const piped = await pipeline([1, 2], (n) => { if (n === 2) throw new Error('no'); return n })
const par = await parallel([() => agent('ok'), () => { throw new Error('no') }, 'not a function'])
return { piped, par }`,
    });
    expect(run.result).toEqual({
      piped: [1, null],
      par: ["echo:ok", null, null],
    });
  });

  test("caps concurrency and total agents", async () => {
    let running = 0;
    let peak = 0;
    const spawner: SubagentSpawner = async (request) => {
      running++;
      peak = Math.max(peak, running);
      await Bun.sleep(5);
      running--;
      return { value: request.prompt, failed: false };
    };
    const run = await executeWorkflow(spawner, {
      script: `${META}
const done = await parallel(Array.from({length: 6}, (_, i) => () => agent('p' + i)))
let capped = null
try { await agent('too many') } catch (e) { capped = e.message }
return { done: done.length, capped }`,
      maxConcurrent: 2,
      maxTotalAgents: 6,
    });
    expect(peak).toBe(2);
    expect(run.result).toEqual({
      done: 6,
      capped: "Lifetime agent cap of 6 reached.",
    });
  });

  test("caps decisions independently without calling the provider", async () => {
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
const errors = []
for (let i = 0; i < 3; i++) {
  try { await decide(null, {}) } catch (e) { errors.push(e.message) }
}
return errors`,
      maxTotalDecisions: 2,
    });
    expect(run.result).toEqual([
      "decide() state must be a string, object, or array.",
      "decide() state must be a string, object, or array.",
      "Lifetime decision cap of 2 reached.",
    ]);
    expect(run.totalTokens).toBe(0);
  });

  test("validates hook arguments", async () => {
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
const errors = []
for (const call of [
  () => agent(''),
  () => agent('x', 'opts'),
  () => agent('x', {maxToolCalls: 0}),
  () => agent('x', {maxToolCalls: 1.5}),
  () => agent('x', {maxToolCalls: Number.MAX_SAFE_INTEGER + 1}),
  () => parallel('nope'),
  () => pipeline('nope'),
  () => phase(''),
]) {
  try { await call() } catch (e) { errors.push(e.message) }
}
return errors`,
    });
    expect(run.result).toEqual([
      "agent() requires a non-empty prompt string.",
      "agent() options must be an object.",
      "agent() maxToolCalls must be a positive safe integer.",
      "agent() maxToolCalls must be a positive safe integer.",
      "agent() maxToolCalls must be a positive safe integer.",
      "parallel() takes an array of zero-arg functions.",
      "pipeline() takes an array of items followed by stage functions.",
      "phase() requires a title string.",
    ]);
  });

  test("rejects TypeScript and missing meta with a clear parse error", async () => {
    await expect(
      executeWorkflow(echoSpawner(), {
        script: `${META}const x: number = 1\nreturn x`,
      }),
    ).rejects.toThrow(/plain JavaScript/);
    await expect(
      executeWorkflow(echoSpawner(), { script: "return 1" }),
    ).rejects.toThrow(/export const meta/);
  });

  test("appends each outcome to the journal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-journal-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      await executeWorkflow(echoSpawner(), {
        script: `${META}await agent('one', { label: 'L' }); await agent('two')`,
        journalPath,
      });
      const lines = readFileSync(journalPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines).toEqual([
        {
          callIndex: 0,
          label: "L",
          prompt: "one",
          outcome: { value: "echo:one", failed: false },
        },
        {
          callIndex: 1,
          label: "two",
          prompt: "two",
          outcome: { value: "echo:two", failed: false },
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("journals a continuation attempt with the same worker ID and raw result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-resume-journal-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      const seen: SubagentRequest[] = [];
      const run = await executeWorkflow(
        async (request, _signal, hooks) => {
          seen.push(request);
          hooks?.onStarted?.("conv-same-worker");
          return {
            value: request.prompt === "first" ? null : "raw reply",
            failed: request.prompt === "first",
            conversationId: "conv-same-worker",
          };
        },
        {
          script: `${META}
const failed = await agent('first')
return await agent('continue', { conversationId: 'conv-same-worker' })`,
          journalPath,
        },
      );
      expect(run.result).toBe("raw reply");
      expect(seen.map((r) => r.options.conversationId)).toEqual([
        undefined,
        "conv-same-worker",
      ]);
      const entries = readFileSync(journalPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(entries).toHaveLength(4);
      expect(entries[0]).toMatchObject({
        kind: "agent_started",
        conversationId: "conv-same-worker",
      });
      expect(entries[1].outcome.conversationId).toBe("conv-same-worker");
      expect(entries[3]).toMatchObject({
        resumedConversationId: "conv-same-worker",
        outcome: { conversationId: "conv-same-worker", value: "raw reply" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("abort rejects the run and interrupts in-flight subagents", async () => {
    const controller = new AbortController();
    let aborted = false;
    const spawner: SubagentSpawner = (_request, signal) =>
      new Promise<SubagentOutcome>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ value: null, failed: true, error: "interrupted" });
        });
      });
    const events: WorkflowProgressEvent[] = [];
    const pending = executeWorkflow(spawner, {
      script: `${META}await agent('slow'); log('after')`,
      signal: controller.signal,
      onProgress: (event) => events.push(event),
    });
    await Bun.sleep(10);
    controller.abort();
    await expect(pending).rejects.toThrow("Workflow aborted.");
    expect(aborted).toBe(true);
    await Bun.sleep(10);
    // Nothing is emitted after the abort, even if the script body continues.
    expect(events.some((e) => e.kind === "log")).toBe(false);
  });

  test("an interrupted subagent still reports its outcome and tokens", async () => {
    const controller = new AbortController();
    const spawner: SubagentSpawner = (_request, signal) =>
      new Promise<SubagentOutcome>((resolve) => {
        signal.addEventListener("abort", () =>
          resolve({
            value: null,
            failed: true,
            error: "interrupted",
            totalTokens: 4_200,
          }),
        );
      });
    const events: WorkflowProgressEvent[] = [];
    const dir = mkdtempSync(join(tmpdir(), "workflow-abort-journal-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      const pending = executeWorkflow(spawner, {
        script: `${META}await agent('slow')`,
        signal: controller.signal,
        journalPath,
        onProgress: (event) => events.push(event),
      });
      await Bun.sleep(10);
      controller.abort();
      await expect(pending).rejects.toThrow("Workflow aborted.");
      // The terminal event and journal line carry what the worker consumed
      // before TaskStop, so /workflows and the journal do not undercount.
      expect(events.at(-1)).toMatchObject({
        kind: "agent",
        status: "error",
        detail: "interrupted",
        totalTokens: 4_200,
      });
      const journal = readFileSync(journalPath, "utf8").trim().split("\n");
      expect(journal).toHaveLength(1);
      expect(JSON.parse(journal[0] ?? "{}").outcome.totalTokens).toBe(4_200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("waits for un-awaited agent() calls before settling", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spawner: SubagentSpawner = async (request) => {
      if (request.prompt === "slow") await gate;
      return { value: request.prompt, failed: false, totalTokens: 10 };
    };
    let settledResult: unknown = "unsettled";
    const pending = executeWorkflow(spawner, {
      script: `${META}agent('slow'); return 'done'`,
    }).then((run) => {
      settledResult = run;
      return run;
    });
    await Bun.sleep(20);
    // The script returned, but its fire-and-forget worker is still running.
    expect(settledResult).toBe("unsettled");
    release();
    const run = await pending;
    expect(run).toMatchObject({
      result: "done",
      agentsSpawned: 1,
      totalTokens: 10,
    });
  });
});

describe("applyUsage", () => {
  test("sums tokens and priced cost across observations", () => {
    const ledger = applyUsage(
      applyUsage(createUsageLedger(), { totalTokens: 100, costUsd: 0.1 }),
      { totalTokens: 40, costUsd: 0.2 },
    );

    expect(ledger.totalTokens).toBe(140);
    expect(ledger.totalCostUsd).toBeCloseTo(0.3, 10);
    expect(ledger.unpriced).toBe(false);
  });

  test("folds a decide() usage into the same ledger as a subagent's", () => {
    const afterAgent = applyUsage(createUsageLedger(), {
      totalTokens: 1_000,
      costUsd: 0.25,
    });
    const afterDecision = applyUsage(afterAgent, {
      totalTokens: 20,
      costUsd: 0.05,
    });

    // decide() is a workflow primitive, not an exclusion from the budget: a
    // priced decision keeps the whole run priceable.
    expect(afterDecision.totalCostUsd).toBeCloseTo(0.3, 10);
    expect(afterDecision.totalTokens).toBe(1_020);
    expect(afterDecision.unpriced).toBe(false);
  });

  test("a delta without a price adds no cost and does not flag on its own", () => {
    const ledger = applyUsage(createUsageLedger(), { totalTokens: 500 });

    expect(ledger.totalCostUsd).toBe(0);
    expect(ledger.unpriced).toBe(false);
  });

  test("unpriced is sticky and keeps the priced part of the ledger", () => {
    const priced = applyUsage(createUsageLedger(), {
      totalTokens: 10,
      costUsd: 0.4,
    });
    const withGap = applyUsage(priced, { totalTokens: 10, unpriced: true });
    const pricedAgain = applyUsage(withGap, { totalTokens: 10, costUsd: 0.6 });

    expect(withGap.totalCostUsd).toBe(0.4);
    expect(withGap.unpriced).toBe(true);
    // Later priced spend is still counted, but the flag never clears: the run
    // total stays a lower bound.
    expect(pricedAgain.totalCostUsd).toBeCloseTo(1, 10);
    expect(pricedAgain.unpriced).toBe(true);
  });
});

describe("workflow cost accounting", () => {
  test("sums priced workers, journals each price, and reports the running total", async () => {
    const spawner: SubagentSpawner = async (request) => ({
      value: request.prompt,
      failed: false,
      totalTokens: 100,
      totalCostUsd: request.prompt === "one" ? 0.1 : 0.2,
    });
    const events: WorkflowProgressEvent[] = [];
    const dir = mkdtempSync(join(tmpdir(), "workflow-cost-journal-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      const run = await executeWorkflow(spawner, {
        script: `${META}await agent('one')
await agent('two')
return 'done'`,
        journalPath,
        onProgress: (event) => events.push(event),
      });

      expect(run.totalCostUsd).toBeCloseTo(0.3, 10);
      expect(run.unpriced).toBe(false);
      const journal = readFileSync(journalPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(journal.map((entry) => entry.costUsd)).toEqual([0.1, 0.2]);
      // Progress events carry the run's cumulative priced spend, so a live
      // display never has to re-derive it from individual agents.
      const done = events
        .filter((e) => e.kind === "agent")
        .filter((e) => e.status === "done");
      expect(done.at(-1)?.totalCostUsd).toBeCloseTo(0.3, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps the priced part of the run and flags the unpriced one", async () => {
    const spawner: SubagentSpawner = async (request) =>
      request.prompt === "priced"
        ? { value: request.prompt, failed: false, totalCostUsd: 0.25 }
        : { value: request.prompt, failed: false, unpriced: true };
    const run = await executeWorkflow(spawner, {
      script: `${META}await agent('priced')
await agent('unpriced')
return 'done'`,
    });

    // An unpriceable worker must not erase the known spend, and must not be
    // silently read as a zero-cost worker.
    expect(run.totalCostUsd).toBe(0.25);
    expect(run.unpriced).toBe(true);
  });

  test("reports zero cost and no unpriced flag when nothing was priced", async () => {
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}await agent('one')
return 'done'`,
    });

    expect(run.totalCostUsd).toBe(0);
    expect(run.unpriced).toBe(false);
  });
});

describe("workflow budget", () => {
  function journalLines(journalPath: string): Array<Record<string, unknown>> {
    return readFileSync(journalPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  test("stops at the agent that crosses maxCostUsd and aborts the in-flight one", async () => {
    const aborted: string[] = [];
    const events: WorkflowProgressEvent[] = [];
    const spawner: SubagentSpawner = (request, signal) => {
      if (request.prompt === "slow") {
        return new Promise<SubagentOutcome>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted.push("slow");
              resolve({ value: null, failed: true, error: "interrupted" });
            },
            { once: true },
          );
        });
      }
      return Promise.resolve({
        value: request.prompt,
        failed: false,
        totalTokens: 100,
        totalCostUsd: 0.03,
      });
    };
    const dir = mkdtempSync(join(tmpdir(), "workflow-budget-journal-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      const pending = executeWorkflow(spawner, {
        script: `${META}const slow = agent('slow')
await agent('one')
await agent('two')
return 'unreachable'`,
        maxCostUsd: 0.05,
        journalPath,
        onProgress: (event) => events.push(event),
      });

      const error = await pending.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(WorkflowBudgetExceededError);
      const budgetError = error as WorkflowBudgetExceededError;
      expect(budgetError.message).toBe(
        "Workflow budget exceeded: $0.06 of $0.05",
      );
      expect(budgetError.maxCostUsd).toBe(0.05);
      expect(budgetError.totalCostUsd).toBeCloseTo(0.06, 10);
      // The agent still running when the cap was crossed was interrupted.
      expect(aborted).toEqual(["slow"]);

      const entries = journalLines(journalPath);
      const budget = entries.find((entry) => entry.kind === "budget");
      expect(budget).toMatchObject({
        kind: "budget",
        maxCostUsd: 0.05,
        unpriced: false,
      });
      expect(budget?.totalCostUsd).toBeCloseTo(0.06, 10);
      // The two priced agents that ran keep their own journal lines.
      expect(
        entries
          .filter((entry) => typeof entry.costUsd === "number")
          .map((entry) => entry.costUsd),
      ).toEqual([0.03, 0.03]);
      // The terminal event for the priced agent reports the cumulative spend.
      const doneEvents = events.filter(
        (event): event is Extract<WorkflowProgressEvent, { kind: "agent" }> =>
          event.kind === "agent" && event.status === "done",
      );
      expect(doneEvents.at(-1)?.totalCostUsd).toBeCloseTo(0.06, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("warns instead of stopping when the run has unpriced spend", async () => {
    const spawner: SubagentSpawner = async (request) => ({
      value: request.prompt,
      failed: false,
      totalTokens: 100,
      totalCostUsd: 0.1,
      unpriced: true,
    });
    const events: WorkflowProgressEvent[] = [];
    const dir = mkdtempSync(join(tmpdir(), "workflow-budget-unpriced-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      const run = await executeWorkflow(spawner, {
        script: `${META}await agent('one')
await agent('two')
return 'done'`,
        maxCostUsd: 0.05,
        journalPath,
        onProgress: (event) => events.push(event),
      });

      // A lower bound never proves the cap was crossed, so the run finishes.
      expect(run.result).toBe("done");
      expect(run.unpriced).toBe(true);
      expect(run.totalCostUsd).toBeCloseTo(0.2, 10);
      const warnings = events.filter(
        (event) => event.kind === "log" && /budget/i.test(event.message),
      );
      expect(warnings).toHaveLength(1);

      const entries = journalLines(journalPath);
      expect(entries.some((entry) => entry.kind === "budget")).toBe(false);
      expect(
        entries.find((entry) => entry.kind === "budget_warning"),
      ).toMatchObject({
        kind: "budget_warning",
        maxCostUsd: 0.05,
        totalCostUsd: 0.1,
        unpriced: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not check a budget that is unset or zero", async () => {
    const spawner: SubagentSpawner = async (request) => ({
      value: request.prompt,
      failed: false,
      totalTokens: 100,
      totalCostUsd: 1,
    });
    for (const maxCostUsd of [undefined, 0]) {
      const dir = mkdtempSync(join(tmpdir(), "workflow-no-budget-"));
      try {
        const journalPath = join(dir, "journal.jsonl");
        const run = await executeWorkflow(spawner, {
          script: `${META}await agent('one')
await agent('two')
return 'done'`,
          maxCostUsd,
          journalPath,
        });

        expect(run.result).toBe("done");
        expect(run.totalCostUsd).toBeCloseTo(2, 10);
        const entries = journalLines(journalPath);
        expect(
          entries.some(
            (entry) =>
              entry.kind === "budget" || entry.kind === "budget_warning",
          ),
        ).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

const TOOL_SCOPE: WorkflowToolScope = {
  listTools: () => [
    { name: "Read", description: "Read a file" },
    { name: "Write", description: "Write a file" },
    { name: "Bash", description: "Run a shell command" },
  ],
  callTool: async (name, args) => {
    if (name === "Write") {
      throw new Error(
        "Tool Write needs approval, which a script cannot request; call it directly or add an allow rule.",
      );
    }
    const filePath = (args as { file_path?: string } | undefined)?.file_path;
    return { content: [{ type: "text", text: `read:${filePath}` }] };
  },
};

describe("workflow script tools", () => {
  test("filters by the allowlist and routes calls through the scope", async () => {
    const { bindings, unknown } = createWorkflowToolBindings(TOOL_SCOPE, [
      "Read",
      "Write",
    ]);
    expect(unknown).toEqual([]);
    expect(bindings?.builtinToolNames).toEqual(["Read", "Write"]);

    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
const listed = await tools.list()
const direct = await tools.Read({ file_path: 'a.ts' })
let writeError = null
try { await tools.call('Write', { file_path: 'b.ts' }) } catch (error) { writeError = error.message }
let blocked = null
try { await tools.call('Bash', { command: 'ls' }) } catch (error) { blocked = error.message }
return {
  names: listed.map((tool) => tool.name),
  direct,
  writeError,
  blocked,
  bash: typeof tools.Bash,
}`,
      ...(bindings ?? {}),
    });

    expect(run.result).toEqual({
      names: ["Read", "Write"],
      direct: "read:a.ts",
      writeError:
        "Tool Write needs approval, which a script cannot request; call it directly or add an allow rule.",
      blocked:
        "Tool Bash is not in this workflow's tools allowlist; allowed: Read, Write.",
      bash: "undefined",
    });
  });

  test("an empty allowlist exposes no tools global", async () => {
    expect(createWorkflowToolBindings(TOOL_SCOPE, [])).toEqual({
      unknown: [],
    });
    expect(
      createWorkflowToolBindings(TOOL_SCOPE, ["Read", "Read"]).bindings
        ?.builtinToolNames,
    ).toEqual(["Read"]);
    const { bindings, unknown } = createWorkflowToolBindings(TOOL_SCOPE, [
      "Read",
      "Nope",
    ]);
    expect(unknown).toEqual(["Nope"]);
    expect(bindings?.builtinToolNames).toEqual(["Read"]);
  });

  test("a workflow without a tool scope has no tools global", async () => {
    // Omitted `tools`: the global is absent, not present-and-empty, so `typeof`
    // is the same answer a script would get for an undeclared identifier.
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}return { tools: typeof tools, call: typeof tools }`,
    });
    expect(run.result).toEqual({ tools: "undefined", call: "undefined" });

    // A name list without a caller has nothing to call; `tools` stays absent.
    const noCaller = await executeWorkflow(echoSpawner(), {
      script: `${META}return typeof tools`,
      builtinToolNames: ["Read"],
      listTools: () => [{ name: "Read", description: "Read a file" }],
    });
    expect(noCaller.result).toBe("undefined");
  });
});

describe("executeToolScript", () => {
  test("passes args and routes tools.call to the injected callTool", async () => {
    const calls: Array<[string, unknown]> = [];
    const result = await executeToolScript({
      script: `const text = await tools.call('Read', args)
return [args.who, text]`,
      args: { who: "world", file_path: "notes.txt" },
      builtinToolNames: ["Read"],
      callTool: async (name, callArgs) => {
        calls.push([name, callArgs]);
        return { content: [{ type: "text", text: "file body" }] };
      },
    });

    expect(result).toEqual(["world", "file body"]);
    expect(calls).toEqual([["Read", { who: "world", file_path: "notes.txt" }]]);
  });

  test("log reports through onProgress", async () => {
    const events: WorkflowProgressEvent[] = [];
    const result = await executeToolScript({
      script: `log('hello ' + args.who); return 'done'`,
      args: { who: "world" },
      onProgress: (event) => events.push(event),
    });

    expect(result).toBe("done");
    expect(events).toEqual([{ kind: "log", message: "hello world" }]);
  });

  test("type annotations fail with the plain-JavaScript parse error", async () => {
    await expect(
      executeToolScript({ script: "const x: number = 1; return x" }),
    ).rejects.toThrow(/Tool script failed to parse/);
    await expect(
      executeToolScript({ script: "const x: number = 1; return x" }),
    ).rejects.toThrow(/plain JavaScript,? not TypeScript/);
  });

  test("exposes no orchestration globals", async () => {
    const result = await executeToolScript({
      script: `const report = {
  agent: typeof agent,
  decide: typeof decide,
  parallel: typeof parallel,
  pipeline: typeof pipeline,
  phase: typeof phase,
  tools: typeof tools,
  log: typeof log,
}
try { await agent('x') } catch (error) { report.agentError = error.name }
return report`,
    });

    expect(result).toEqual({
      agent: "undefined",
      decide: "undefined",
      parallel: "undefined",
      pipeline: "undefined",
      phase: "undefined",
      tools: "object",
      log: "function",
      agentError: "ReferenceError",
    });
  });

  test("lists and describes only the declared tools", async () => {
    const result = await executeToolScript({
      script: `const listed = await tools.list()
const described = await tools.describe('Read')
return {
  names: listed.map((tool) => tool.name),
  described: described && described.description,
  missing: await tools.describe('Nope'),
  undeclared: typeof tools.Nope,
}`,
      builtinToolNames: ["Read"],
      listTools: () => [{ name: "Read", description: "Read a file" }],
    });

    expect(result).toEqual({
      names: ["Read"],
      described: "Read a file",
      missing: undefined,
      undeclared: "undefined",
    });
  });

  test("an errored tool call throws instead of resolving to data", async () => {
    await expect(
      executeToolScript({
        script: `return await tools.call('Bash', { command: 'false' })`,
        callTool: async () => ({
          content: [{ type: "text", text: "exit code 1" }],
          isError: true,
        }),
      }),
    ).rejects.toThrow("Bash failed: exit code 1");
  });

  test("routes console output to the log channel in every runtime", async () => {
    const events: WorkflowProgressEvent[] = [];
    const result = await executeToolScript({
      script: `console.log('via console')
console.warn('warned')
console.info('informed')
console.error('errored')
return typeof console`,
      onProgress: (event) => events.push(event),
    });

    expect(result).toBe("object");
    expect(events).toEqual([
      { kind: "log", message: "via console" },
      { kind: "log", message: "warned" },
      { kind: "log", message: "informed" },
      { kind: "log", message: "errored" },
    ]);
  });

  test("waits for an un-awaited tool call before settling", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let settled: unknown = "unsettled";
    const pending = executeToolScript({
      script: `tools.call('Slow', {}); return 'done'`,
      callTool: async () => {
        await gate;
        return { content: [{ type: "text", text: "slow" }] };
      },
    }).then((value) => {
      settled = value;
      return value;
    });

    await Bun.sleep(20);
    expect(settled).toBe("unsettled");
    release();
    expect(await pending).toBe("done");
  });

  test("counts tool calls and stops at maxToolCalls", async () => {
    const result = await executeToolScript({
      script: `let error = null
for (let i = 0; i < 3; i++) {
  try { await tools.call('Read', { file_path: 'x' }) } catch (caught) { error = caught.message }
}
return error`,
      maxToolCalls: 2,
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });

    expect(result).toBe(
      "Lifetime tool call cap of 2 reached (2 tool calls already made).",
    );
  });
});

describe("executeToolScript globals", () => {
  test("exposes caller-injected globals to the script", async () => {
    const result = await executeToolScript({
      script: "return greeting + ' ' + who",
      globals: { greeting: "hello", who: "monitor" },
    });

    expect(result).toBe("hello monitor");
  });

  test("an injected global wins over the built-in of the same name", async () => {
    const result = await executeToolScript({
      script: "return [log('x'), args.tag]",
      args: { tag: "built-in" },
      globals: {
        log: (message: string) => `custom:${message}`,
        args: { tag: "globals" },
      },
    });

    expect(result).toEqual(["custom:x", "globals"]);
  });

  test("adds no global when none are injected", async () => {
    const result = await executeToolScript({ script: "return typeof args" });

    expect(result).toBe("undefined");
  });
});
