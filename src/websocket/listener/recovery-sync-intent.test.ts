import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ApprovalDecision } from "@/agent/approval-execution";
import {
  STALE_APPROVAL_RECOVERY_DENIAL_REASON,
  STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
} from "@/agent/turn-recovery-policy";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import {
  getListenerStateDir,
  getPendingToolCallsPath,
} from "./listener-state-paths";
import {
  appendPendingToolCallResult,
  appendPendingToolCallStart,
  readPendingToolCallEvidence,
} from "./pending-tool-calls";
import { startRecoveredApprovalContinuation } from "./recovery";
import { recoverApprovalStateForSync } from "./recovery-sync";
import { clearConversationRuntimeState } from "./runtime";
import type { ListenerTransport } from "./transport";
import { finishListenerTurn } from "./turn-terminal";
import type { ConversationRuntime } from "./types";

/**
 * The C-06b wiring: `recoverApprovalStateForSync` must turn the
 * `pending-tool-calls.jsonl` evidence into the `docs/51-6` §4.4 three-way split
 * on **both** sync paths — the execution owner's `recoveredApprovalState.
 * autoDecisions` and the observer's parked `pendingInterruptedResults` — and the
 * §4.6 retention rule must delete only after the evidence is spent.
 *
 * Evidence is written through the real ledger under a temporary
 * `HARUYUKI_HOME`; only the backend read is injected. Execution counts come
 * from the same seam the production restart path uses
 * (`startRecoveredApprovalContinuation`'s `executeApprovalBatch`), so "runs
 * nothing" is a counted assertion, not a comment.
 */

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let homeDir = "";

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "haruyuki-recovery-sync-intent-"));
  process.env.HARUYUKI_HOME = homeDir;
});

afterEach(() => {
  if (previousHaruyukiHome === undefined) {
    delete process.env.HARUYUKI_HOME;
  } else {
    process.env.HARUYUKI_HOME = previousHaruyukiHome;
  }
  try {
    rmSync(homeDir, { recursive: true, force: true, maxRetries: 10 });
  } catch (error) {
    console.warn(
      `[recovery-sync-intent.test] could not remove ${homeDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
});

const scope = { agent_id: "agent-1", conversation_id: "conv-1" } as const;

type Approval = {
  toolCallId: string;
  toolName: string;
  toolArgs: string;
};

const startedApproval: Approval = {
  toolCallId: "call-started",
  toolName: "Bash",
  toolArgs: '{"command":"echo started"}',
};

const completedApproval: Approval = {
  toolCallId: "call-completed",
  toolName: "Bash",
  toolArgs: '{"command":"echo completed"}',
};

const unstartedApproval: Approval = {
  toolCallId: "call-unstarted",
  toolName: "Bash",
  toolArgs: '{"command":"echo unstarted"}',
};

function createScopedRuntime(
  conversationId: string = scope.conversation_id,
): ConversationRuntime {
  return getOrCreateScopedRuntime(createRuntime(), "agent-1", conversationId);
}

function createTransport(): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: () => {},
  };
}

function createDeps(approvals: Approval[]) {
  return {
    getBackend: (() => ({
      retrieveAgent: async () => ({ id: "agent-1" }),
    })) as never,
    getResumeDataFromBackend: (async () => ({
      pendingApproval: approvals[0] ?? null,
      pendingApprovals: approvals,
      messageHistory: [],
    })) as never,
  };
}

async function seedStart(
  approval: Approval,
  conversationId: string = scope.conversation_id,
): Promise<void> {
  await appendPendingToolCallStart({
    runId: "run-1",
    toolCallId: approval.toolCallId,
    toolName: approval.toolName,
    conversationId,
    agentId: "agent-1",
  });
}

async function seedResult(
  approval: Approval,
  outcome: "ok" | "error" | "denied" | "cancelled" = "ok",
): Promise<void> {
  await appendPendingToolCallResult({
    runId: "run-1",
    toolCallId: approval.toolCallId,
    outcome,
  });
}

/**
 * Give the ledger a row without touching this conversation: the file exists
 * (so "no start for this call" really means unstarted), and `forget` for
 * `conv-1` has nothing to rewrite.
 */
async function seedOtherConversationRow(): Promise<void> {
  await seedStart(
    { toolCallId: "call-decoy", toolName: "Read", toolArgs: "{}" },
    "conv-other",
  );
}

/**
 * Run the production restart path with a counted execution seam. Mirrors
 * `executeSingleDecision`: a precomputed result short-circuits execution, so
 * only a plain `approve` counts as a run.
 */
async function runRecoveredContinuation(
  runtime: ConversationRuntime,
  executions: { count: number },
  onBeforeExecute?: () => void,
): Promise<boolean> {
  return startRecoveredApprovalContinuation(
    runtime,
    createTransport(),
    async (
      _message,
      _socket,
      ownerRuntime,
      _onStatus,
      _conn,
      _batch,
      lease,
    ) => {
      if (lease) ownerRuntime.turnLifecycle.finish(lease, "end_turn");
    },
    {
      dependencies: {
        ensureSecretsHydrated: async () => {},
        prepareToolExecutionContext: async () =>
          ({
            toolset: "codex",
            toolsetPreference: "auto",
            preparedToolContext: {
              contextId: "context-1",
              loadedToolNames: [],
              clientTools: [],
              clientSkills: [],
            },
          }) as never,
        executeApprovalBatch: (async (batch: ApprovalDecision[]) => {
          onBeforeExecute?.();
          for (const decision of batch) {
            if (decision.type === "approve" && !decision.precomputedResult) {
              executions.count += 1;
            }
          }
          return batch.map((decision) =>
            decision.type === "deny"
              ? {
                  type: "approval" as const,
                  tool_call_id: decision.approval.toolCallId,
                  approve: false as const,
                  reason: decision.reason,
                }
              : {
                  type: "tool" as const,
                  tool_call_id: decision.approval.toolCallId,
                  tool_return:
                    decision.precomputedResult?.toolReturn ?? "executed",
                  status: decision.precomputedResult?.status ?? "success",
                },
          );
        }) as never,
      },
    },
  );
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error("timed out waiting for the ledger to settle");
}

describe("sync recovery uses the pending-tool-calls evidence", () => {
  test("started evidence denies with the started reason and executes nothing", async () => {
    await seedStart(startedApproval);

    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([startedApproval]),
      { resumeInterruptedTurn: true },
    );

    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      {
        type: "deny",
        approval: startedApproval,
        reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
      },
    ]);
    // The stale-reason constant is not the verdict for evidence-backed calls.
    expect(
      runtime.recoveredApprovalState?.autoDecisions?.[0]?.type === "deny"
        ? runtime.recoveredApprovalState.autoDecisions[0].reason ===
            STALE_APPROVAL_RECOVERY_DENIAL_REASON
        : false,
    ).toBe(false);

    const executions = { count: 0 };
    expect(await runRecoveredContinuation(runtime, executions)).toBe(true);
    expect(executions.count).toBe(0);
  });

  test("completed evidence approves with a precomputed result and executes nothing", async () => {
    await seedStart(completedApproval);
    await seedResult(completedApproval, "ok");

    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([completedApproval]),
      { resumeInterruptedTurn: true },
    );

    const decisions = runtime.recoveredApprovalState?.autoDecisions ?? [];
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      type: "approve",
      approval: completedApproval,
      precomputedResult: { status: "success" },
    });
    const precomputed =
      decisions[0]?.type === "approve" ? decisions[0].precomputedResult : null;
    expect(precomputed?.toolReturn).toContain("not run again");

    const executions = { count: 0 };
    expect(await runRecoveredContinuation(runtime, executions)).toBe(true);
    expect(executions.count).toBe(0);
  });

  test("a missing ledger denies every pending call (R11: no evidence at all)", async () => {
    // No seed at all: the ledger file does not exist. That is the pre-ledger
    // upgrade case — the call may already have run under a build that did not
    // record intent — so it must deny rather than approve.
    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([unstartedApproval]),
      { resumeInterruptedTurn: true },
    );

    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      {
        type: "deny",
        approval: unstartedApproval,
        reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
      },
    ]);

    const executions = { count: 0 };
    expect(await runRecoveredContinuation(runtime, executions)).toBe(true);
    expect(executions.count).toBe(0);
  });

  test("unstarted evidence approves and runs the call once (positive control)", async () => {
    // The ledger exists (another conversation has a row) but this call has no
    // start row at all: the evidence proves nothing ran.
    await seedOtherConversationRow();
    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([unstartedApproval]),
      { resumeInterruptedTurn: true },
    );

    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      { type: "approve", approval: unstartedApproval },
    ]);

    const executions = { count: 0 };
    expect(await runRecoveredContinuation(runtime, executions)).toBe(true);
    // Same counter as the deny cases above: this is what makes those zeros real.
    expect(executions.count).toBe(1);
  });

  test("a damaged evidence row conservatively denies every pending call", async () => {
    await seedStart(startedApproval);
    writeFileSync(
      getPendingToolCallsPath(),
      `${readFileSync(getPendingToolCallsPath(), "utf-8")}{not json\n`,
      "utf-8",
    );

    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([unstartedApproval]),
      { resumeInterruptedTurn: true },
    );

    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      {
        type: "deny",
        approval: unstartedApproval,
        reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
      },
    ]);

    const executions = { count: 0 };
    expect(await runRecoveredContinuation(runtime, executions)).toBe(true);
    expect(executions.count).toBe(0);
  });

  test("an unreadable evidence ledger conservatively denies every pending call", async () => {
    // A directory at the ledger path makes the tolerant read fail (EISDIR):
    // unknown evidence must not become "never started".
    mkdirSync(getListenerStateDir(), { recursive: true });
    mkdirSync(getPendingToolCallsPath());

    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([unstartedApproval]),
      { resumeInterruptedTurn: true },
    );

    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      {
        type: "deny",
        approval: unstartedApproval,
        reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
      },
    ]);

    const executions = { count: 0 };
    expect(await runRecoveredContinuation(runtime, executions)).toBe(true);
    expect(executions.count).toBe(0);
  });
});

describe("observer sync parks the same three-way split", () => {
  test("pendingInterruptedResults carries deny, replayed result, and approval", async () => {
    await seedStart(startedApproval);
    await seedStart(completedApproval);
    await seedResult(completedApproval, "ok");
    // unstartedApproval deliberately has no row.

    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([startedApproval, completedApproval, unstartedApproval]),
    );

    expect(runtime.recoveredApprovalState).toBeNull();
    expect(runtime.pendingInterruptedContext).toEqual({
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      continuationEpoch: runtime.continuationEpoch,
    });
    const parked = runtime.pendingInterruptedResults ?? [];
    expect(parked).toHaveLength(3);

    // Started: the same denial an owner sync would send.
    expect(parked[0]).toEqual({
      type: "approval",
      tool_call_id: startedApproval.toolCallId,
      approve: false,
      reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
    });
    // Completed: the recorded outcome is replayed; no execution is requested.
    expect(parked[1]).toMatchObject({
      type: "tool",
      tool_call_id: completedApproval.toolCallId,
      status: "success",
    });
    expect(parked[1]?.type === "tool" ? parked[1].tool_return : "").toContain(
      "not run again",
    );
    // Unstarted: the normal approval path owns it, so nothing is denied just
    // because no live client can answer it.
    expect(parked[2]).toEqual({
      type: "approval",
      tool_call_id: unstartedApproval.toolCallId,
      approve: true,
    });
  });

  test("an observer sync keeps the owner's evidence for the owner to spend", async () => {
    await seedStart(startedApproval);

    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([startedApproval]),
    );

    // This listener has not consumed anything: another process may still be
    // executing the call, so §4.6's delete happens on the owner's sync.
    expect(readPendingToolCallEvidence(scope.conversation_id).starts.size).toBe(
      1,
    );
  });
});

describe("recovered execution records its intent (§4.3)", () => {
  test("the start row is durable before the batch runs and the result follows it", async () => {
    await seedOtherConversationRow();
    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([unstartedApproval]),
      { resumeInterruptedTurn: true },
    );

    // What the execute seam sees is exactly what a crash at this instant would
    // leave on disk: one start row, no result row. That is why the restart then
    // denies instead of running the call again.
    const observed: { starts: number; results: number } = {
      starts: -1,
      results: -1,
    };
    const executions = { count: 0 };
    expect(
      await runRecoveredContinuation(runtime, executions, () => {
        const evidence = readPendingToolCallEvidence(scope.conversation_id);
        observed.starts = evidence.starts.size;
        observed.results = evidence.results.size;
      }),
    ).toBe(true);
    expect(executions.count).toBe(1);
    expect(observed).toEqual({ starts: 1, results: 0 });

    const evidence = readPendingToolCallEvidence(scope.conversation_id);
    expect(evidence.starts.get(unstartedApproval.toolCallId)?.toolName).toBe(
      "Bash",
    );
    expect(evidence.results.get(unstartedApproval.toolCallId)?.outcome).toBe(
      "ok",
    );
  });

  test("a start row that cannot be written keeps the batch from executing", async () => {
    await seedOtherConversationRow();
    const ledgerPath = getPendingToolCallsPath();
    // Readable but not appendable: reading says "unstarted", the start write
    // fails, and §4.3 says the batch must not run at all.
    chmodSync(ledgerPath, 0o444);
    try {
      const runtime = createScopedRuntime();
      await recoverApprovalStateForSync(
        runtime,
        scope,
        createDeps([unstartedApproval]),
        { resumeInterruptedTurn: true },
      );
      expect(runtime.recoveredApprovalState?.autoDecisions?.[0]).toMatchObject({
        type: "approve",
      });

      const executions = { count: 0 };
      expect(await runRecoveredContinuation(runtime, executions)).toBe(true);
      expect(executions.count).toBe(0);
      expect(
        readPendingToolCallEvidence(scope.conversation_id).starts.size,
      ).toBe(0);
    } finally {
      chmodSync(ledgerPath, 0o666);
    }
  });

  test("a crash inside the recovered execution makes the restart deny, not re-run", async () => {
    // Real process kill right after the recovered batch's start row and before
    // any result: the exact window §4.3 exists for.
    const scriptPath = join(homeDir, "recovery-crash-runner.ts");
    writeFileSync(scriptPath, recoveryCrashRunnerSource(), "utf-8");
    const child = Bun.spawn({
      cmd: [process.execPath, "run", scriptPath],
      cwd: process.cwd(),
      env: { ...process.env, HARUYUKI_HOME: homeDir },
      stdout: "ignore",
      stderr: "pipe",
    });
    const exitCode = await child.exited;
    const stderr = await new Response(child.stderr).text();
    expect(stderr).toBe("");
    expect(exitCode).toBe(137);

    const evidence = readPendingToolCallEvidence(scope.conversation_id);
    expect(evidence.starts.get(unstartedApproval.toolCallId)?.toolName).toBe(
      "Bash",
    );
    expect(evidence.results.size).toBe(0);

    // Restart: the same pending call is now "started, no result" → deny.
    const runtime = createScopedRuntime();
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([unstartedApproval]),
      { resumeInterruptedTurn: true },
    );
    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      {
        type: "deny",
        approval: unstartedApproval,
        reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
      },
    ]);
    const executions = { count: 0 };
    expect(await runRecoveredContinuation(runtime, executions)).toBe(true);
    expect(executions.count).toBe(0);
  }, 20_000);
});

/**
 * A child process that enters the recovered continuation with one approved call
 * and dies inside `executeApprovalBatch` — after the intent row, before any
 * result. Any tool execution would have to come through that seam, so nothing
 * has run when it exits.
 */
function recoveryCrashRunnerSource(): string {
  const moduleUrl = (relativePath: string) =>
    pathToFileURL(join(process.cwd(), "src/websocket/listener", relativePath))
      .href;
  return `
import { getOrCreateScopedRuntime } from ${JSON.stringify(moduleUrl("conversation-runtime.ts"))};
import { createRuntime } from ${JSON.stringify(moduleUrl("lifecycle.ts"))};
import { startRecoveredApprovalContinuation } from ${JSON.stringify(moduleUrl("recovery.ts"))};

const approval = ${JSON.stringify(unstartedApproval)};
const runtime = getOrCreateScopedRuntime(createRuntime(), "agent-1", "conv-1");
runtime.recoveredApprovalState = {
  agentId: "agent-1",
  conversationId: "conv-1",
  autoDecisions: [{ type: "approve", approval }],
  allApprovals: [approval],
};
await startRecoveredApprovalContinuation(
  runtime,
  { kind: "local", bufferedAmount: 0, isOpen: () => true, send: () => {} },
  async (_message, _socket, owner, _onStatus, _conn, _batch, lease) => {
    if (lease) owner.turnLifecycle.finish(lease, "end_turn");
  },
  {
    dependencies: {
      ensureSecretsHydrated: async () => {},
      prepareToolExecutionContext: async () => ({
        toolset: "codex",
        toolsetPreference: "auto",
        preparedToolContext: {
          contextId: "context-1",
          loadedToolNames: [],
          clientTools: [],
          clientSkills: [],
        },
      }),
      executeApprovalBatch: async () => {
        process.exit(137);
      },
    },
  },
);
`;
}

describe("pending-tool-calls retention (§4.6)", () => {
  test("a normal conversation end deletes only this conversation's rows", async () => {
    await seedStart(startedApproval);
    await seedResult(startedApproval, "ok");
    await seedStart(unstartedApproval, "conv-2");
    await seedResult(unstartedApproval, "ok");

    const runtime = createScopedRuntime();
    clearConversationRuntimeState(runtime);

    // The delete is fire-and-forget: wait for it to land.
    await waitFor(
      () =>
        readPendingToolCallEvidence(scope.conversation_id).starts.size === 0,
    );
    const other = readPendingToolCallEvidence("conv-2");
    expect(other.starts.get(unstartedApproval.toolCallId)).toBeDefined();
    expect(other.results.get(unstartedApproval.toolCallId)).toBeDefined();
  });

  test("a failed session keeps its rows until the owner sync spends them", async () => {
    await seedStart(completedApproval);
    await seedResult(completedApproval, "ok");

    // A failed turn reaches its terminal state — the same helper the production
    // error path uses — but never the normal-end reset, so the evidence
    // survives. A crash is the same shape: no terminal helper runs at all.
    const runtime = createScopedRuntime();
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      initialStatus: "PROCESSING_API_RESPONSE",
    });
    const transition = finishListenerTurn(runtime, lease, {
      stopReason: "error",
      conversationId: scope.conversation_id,
      error: "provider request failed",
      ledgerUsage: () => {},
    });
    expect(transition.finished).toBe(true);
    expect(runtime.turnLifecycle.kind).toBe("idle");
    // Give any fire-and-forget cleanup on this path a chance to land before
    // asserting retention: evidence still on disk must mean nothing deleted it.
    // (A ledger rewrite costs ~180 ms on Windows: temp file, fsync, rename.)
    await Bun.sleep(400);
    expect(readPendingToolCallEvidence(scope.conversation_id).starts.size).toBe(
      1,
    );

    // The next successful sync rebuilds from that evidence, then clears it.
    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([completedApproval]),
      { resumeInterruptedTurn: true },
    );
    expect(runtime.recoveredApprovalState?.autoDecisions?.[0]).toMatchObject({
      type: "approve",
      precomputedResult: { status: "success" },
    });
    expect(readPendingToolCallEvidence(scope.conversation_id).starts.size).toBe(
      0,
    );
  });
});

/**
 * Mutation checks performed by hand against this file (each turns the named
 * case red, then the source was restored):
 *
 * 1. Point `buildRecoveryDecisions` back at an unconditional stale denial
 *    (`pendingApprovals.map(() => ({ type: "deny", reason: STALE_... }))`):
 *    the completed-evidence case fails (expects approve + precomputed), and the
 *    observer case fails on the replayed tool result.
 * 2. Run the `forgetPendingToolCalls` call from the failed-session path too
 *    (e.g. inside the terminal error branch): the "failed session keeps its
 *    rows" case fails on its first ledger assertion.
 * 3. Report `exists: true` from `createPendingToolCallEvidenceLookup`
 *    (i.e. treat a missing ledger as an existing empty one): "a missing ledger
 *    denies every pending call" fails — it approves and runs the call once.
 * 4. Drop `recordToolCallStarts`/`recordToolCallResults` from the recovered
 *    continuation (execute the batch directly): "the start row is durable before
 *    the batch runs" fails on its seam observation (starts 0) and the crash
 *    case no longer finds evidence on restart.
 */
