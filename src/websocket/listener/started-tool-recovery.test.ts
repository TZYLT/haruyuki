import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ApprovalDecision } from "@/agent/approval-execution";
import {
  buildPendingToolCallRecoveryDecisions,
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
  classifyPendingToolCall,
  createPendingToolCallEvidenceLookup,
  readPendingToolCallEvidence,
} from "./pending-tool-calls";
import { startRecoveredApprovalContinuation } from "./recovery";
import { clearConversationRuntimeState } from "./runtime";
import type { ListenerTransport } from "./transport";
import { handleApprovalStop } from "./turn-approval";
import { createTurnInputState } from "./turn-input-state";
import type { ConversationRuntime } from "./types";

/**
 * End-to-end: crash after a tool call's `start` row, restart, and prove the
 * recorded call is denied instead of executed a second time (`docs/51-6` §4.4,
 * §5.2 last three rows, §7.2).
 *
 * The crash runs in a child process with
 * `HARUYUKI_DEBUG_CRASH_AFTER_TOOL_START=1`, so it exercises the real
 * `process.exit(137)` hook rather than an exception the parent could swallow.
 * The restart then builds a brand-new runtime and drives
 * `startRecoveredApprovalContinuation`, the listener's production restart path.
 */

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let homeDir = "";

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "haruyuki-started-tool-recovery-"));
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
      `[started-tool-recovery.test] could not remove ${homeDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
});

const approval = {
  toolCallId: "call-1",
  toolName: "Bash",
  toolArgs: JSON.stringify({ command: "echo should-not-run" }),
};

function createTransport(): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: () => {},
  };
}

function createScopedRuntime(): ConversationRuntime {
  return getOrCreateScopedRuntime(createRuntime(), "agent-1", "conv-1");
}

/**
 * The child process that dies inside `handleApprovalStop` after the start row.
 * It imports the repo modules through absolute file URLs, injects the same
 * `executeApprovalBatch` seam the parent tests use, and leaves a marker if the
 * batch ever ran (it must not).
 */
function crashRunnerSource(): string {
  const moduleUrl = (relativePath: string) =>
    pathToFileURL(join(process.cwd(), "src/websocket/listener", relativePath))
      .href;
  return `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getOrCreateScopedRuntime } from ${JSON.stringify(moduleUrl("conversation-runtime.ts"))};
import { createRuntime } from ${JSON.stringify(moduleUrl("lifecycle.ts"))};
import { handleApprovalStop } from ${JSON.stringify(moduleUrl("turn-approval.ts"))};
import { createTurnInputState } from ${JSON.stringify(moduleUrl("turn-input-state.ts"))};

const approval = ${JSON.stringify(approval)};
const runtime = getOrCreateScopedRuntime(createRuntime(), "agent-1", "conv-1");
const turnLease = runtime.turnLifecycle.begin({
  origin: "message",
  workingDirectory: process.cwd(),
  initialStatus: "PROCESSING_API_RESPONSE",
});
runtime.turnLifecycle.setRunId(turnLease, "run-1");
const marker = join(process.env.HARUYUKI_HOME ?? "", "executed");
await handleApprovalStop({
  approvals: [approval],
  runtime,
  socket: { kind: "local", bufferedAmount: 0, isOpen: () => true, send: () => {} },
  agentId: "agent-1",
  conversationId: "conv-1",
  turnWorkingDirectory: process.cwd(),
  turnPermissionModeState: { mode: "strict" },
  dequeuedBatchId: "batch-1",
  runId: "run-1",
  msgRunIds: ["run-1"],
  turnInput: createTurnInputState([]),
  pendingNormalizationInterruptedToolCallIds: [],
  turnToolContextId: null,
  turnLease,
  buildSendOptions: () => ({}),
  dependencies: {
    classifyApprovals: async () => ({
      autoAllowed: [{ approval }],
      autoDenied: [],
      needsUserInput: [],
    }),
    executeApprovalBatch: async () => {
      writeFileSync(marker, "executed");
      if (!existsSync(marker)) throw new Error("cannot write execution marker");
      return [
        {
          type: "tool",
          tool_call_id: approval.toolCallId,
          tool_return: "executed",
          status: "success",
        },
      ];
    },
    ensureSecretsHydrated: async () => {},
  },
});
`;
}

async function runCrashChild(): Promise<{ exitCode: number; stderr: string }> {
  const scriptPath = join(homeDir, "crash-runner.ts");
  writeFileSync(scriptPath, crashRunnerSource(), "utf-8");
  const child = Bun.spawn({
    cmd: [process.execPath, "run", scriptPath],
    cwd: process.cwd(),
    env: {
      ...process.env,
      HARUYUKI_HOME: homeDir,
      HARUYUKI_DEBUG_CRASH_AFTER_TOOL_START: "1",
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  const exitCode = await child.exited;
  const stderr = await new Response(child.stderr).text();
  return { exitCode, stderr };
}

/** The restart path executes only decisions that are not denied. */
async function runRecoveredContinuation(
  runtime: ConversationRuntime,
  decisions: ApprovalDecision[],
  executions: { count: number },
  received: ApprovalDecision[][] = [],
): Promise<boolean> {
  runtime.recoveredApprovalState = {
    agentId: "agent-1",
    conversationId: "conv-1",
    autoDecisions: decisions,
    allApprovals: [approval],
  };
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
          received.push(batch);
          for (const decision of batch) {
            // Mirrors `executeSingleDecision`: a precomputed result short-
            // circuits execution; only a plain approve actually runs a tool.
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

describe("started tool-call recovery", () => {
  test("a crash after the start row leaves started evidence and runs nothing", async () => {
    const crash = await runCrashChild();
    expect(crash.stderr).toBe("");
    expect(crash.exitCode).toBe(137);
    expect(existsSync(join(homeDir, "executed"))).toBe(false);

    const evidence = readPendingToolCallEvidence("conv-1");
    expect(evidence.starts.get(approval.toolCallId)?.toolName).toBe("Bash");
    expect(evidence.results.size).toBe(0);
    expect(classifyPendingToolCall(evidence, approval.toolCallId)).toBe(
      "started",
    );
  }, 20_000);

  test("restart denies the started call and does not execute it again", async () => {
    const crash = await runCrashChild();
    expect(crash.exitCode).toBe(137);

    // New process state, same on-disk evidence.
    const restartedRuntime = createScopedRuntime();
    const executions = { count: 0 };
    try {
      const evidence = readPendingToolCallEvidence("conv-1");
      const decisions = buildPendingToolCallRecoveryDecisions(
        [approval],
        createPendingToolCallEvidenceLookup(evidence),
      ) as ApprovalDecision[];
      expect(decisions).toEqual([
        {
          type: "deny",
          approval,
          reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
        },
      ]);

      const received: ApprovalDecision[][] = [];
      const handled = await runRecoveredContinuation(
        restartedRuntime,
        decisions,
        executions,
        received,
      );

      expect(handled).toBe(true);
      // Not executed a second time: the crashed batch never ran, and the
      // recovered batch is a denial.
      expect(executions.count).toBe(0);
      expect(existsSync(join(homeDir, "executed"))).toBe(false);
      expect(received).toHaveLength(1);
      expect(received[0]?.[0]).toMatchObject({
        type: "deny",
        reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
      });
    } finally {
      clearConversationRuntimeState(restartedRuntime);
    }
  }, 20_000);

  test("no recorded start means the call may run exactly once", async () => {
    // Positive control: it proves the counter in the deny case is live, and it
    // is the case a wrong `started -> unstarted` classification would produce.
    //
    // The ledger must exist for this to be "unstarted" rather than "no evidence
    // at all": a missing file is denied by the batch rule (a pre-ledger install
    // may have executed the call the previous build never logged). Seed one
    // unrelated row so the file is present but this call has no start.
    await appendPendingToolCallStart({
      runId: "run-0",
      toolCallId: "call-earlier",
      toolName: "Read",
      conversationId: "conv-1",
      agentId: "agent-1",
    });
    const runtime = createScopedRuntime();
    const executions = { count: 0 };
    try {
      const decisions = buildPendingToolCallRecoveryDecisions(
        [approval],
        createPendingToolCallEvidenceLookup(
          readPendingToolCallEvidence("conv-1"),
        ),
      ) as ApprovalDecision[];
      expect(decisions).toEqual([{ type: "approve", approval }]);

      const handled = await runRecoveredContinuation(
        runtime,
        decisions,
        executions,
      );
      expect(handled).toBe(true);
      expect(executions.count).toBe(1);
    } finally {
      clearConversationRuntimeState(runtime);
    }
  });

  test("completed evidence approves with a precomputed result and runs nothing", async () => {
    await appendPendingToolCallStart({
      runId: "run-1",
      toolCallId: approval.toolCallId,
      toolName: approval.toolName,
      conversationId: "conv-1",
      agentId: "agent-1",
    });
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: approval.toolCallId,
      outcome: "ok",
    });

    const runtime = createScopedRuntime();
    const executions = { count: 0 };
    try {
      const evidence = readPendingToolCallEvidence("conv-1");
      expect(classifyPendingToolCall(evidence, approval.toolCallId)).toBe(
        "completed",
      );
      const decisions = buildPendingToolCallRecoveryDecisions(
        [approval],
        createPendingToolCallEvidenceLookup(evidence),
      ) as ApprovalDecision[];
      expect(decisions[0]).toMatchObject({
        type: "approve",
        precomputedResult: { status: "success" },
      });

      const handled = await runRecoveredContinuation(
        runtime,
        decisions,
        executions,
      );
      expect(handled).toBe(true);
      expect(executions.count).toBe(0);
    } finally {
      clearConversationRuntimeState(runtime);
    }
  });

  test("a completed batch records ok and denied result rows", async () => {
    const runtime = createScopedRuntime();
    const deniedApproval = {
      toolCallId: "call-denied",
      toolName: "Write",
      toolArgs: "{}",
    };
    const turnLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      initialStatus: "PROCESSING_API_RESPONSE",
    });
    runtime.turnLifecycle.setRunId(turnLease, "run-1");
    try {
      const branch = await handleApprovalStop({
        approvals: [approval, deniedApproval],
        runtime,
        socket: createTransport(),
        agentId: "agent-1",
        conversationId: "conv-1",
        turnWorkingDirectory: process.cwd(),
        turnPermissionModeState: { mode: "strict" },
        dequeuedBatchId: "batch-1",
        runId: "run-1",
        msgRunIds: ["run-1"],
        turnInput: createTurnInputState([]),
        pendingNormalizationInterruptedToolCallIds: [],
        turnToolContextId: null,
        turnLease,
        buildSendOptions: () => ({}),
        dependencies: {
          classifyApprovals: (async () => ({
            autoAllowed: [{ approval }],
            autoDenied: [
              {
                approval: deniedApproval,
                permission: {},
                denyReason: "denied by test policy",
              },
            ],
            needsUserInput: [],
          })) as never,
          executeApprovalBatch: (async () => [
            {
              type: "tool" as const,
              tool_call_id: approval.toolCallId,
              tool_return: "done",
              status: "success" as const,
            },
          ]) as never,
          ensureSecretsHydrated: async () => {},
          sendApprovalContinuation: (async () => ({
            kind: "terminal" as const,
            drainResult: { stopReason: "end_turn" as const, apiDurationMs: 0 },
          })) as never,
        },
      });
      expect(branch.kind).toBe("terminal");

      const evidence = readPendingToolCallEvidence("conv-1");
      expect(evidence.starts.get(approval.toolCallId)?.toolName).toBe("Bash");
      expect(evidence.results.get(approval.toolCallId)?.outcome).toBe("ok");
      // The denial row has no `start`, so a conversation-scoped read cannot
      // attribute it; the unfiltered read still records the outcome.
      expect(
        readPendingToolCallEvidence().results.get(deniedApproval.toolCallId)
          ?.outcome,
      ).toBe("denied");
      expect(classifyPendingToolCall(evidence, approval.toolCallId)).toBe(
        "completed",
      );
    } finally {
      clearConversationRuntimeState(runtime);
    }
  });

  test("a corrupt ledger denies instead of approving", () => {
    mkdirSync(getListenerStateDir(), { recursive: true });
    writeFileSync(getPendingToolCallsPath(), "not json\n");
    const evidence = readPendingToolCallEvidence("conv-1");
    expect(evidence.badLineCount).toBe(1);
    expect(classifyPendingToolCall(evidence, approval.toolCallId)).toBe(
      "started",
    );
  });
});
