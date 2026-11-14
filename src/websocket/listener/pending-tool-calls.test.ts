import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryAcquireFileLock } from "@/utils/file-lock";
import {
  getListenerStateDir,
  getPendingToolCallsPath,
} from "./listener-state-paths";
import {
  appendPendingToolCallResult,
  appendPendingToolCallStart,
  classifyPendingToolCall,
  createPendingToolCallEvidenceLookup,
  forgetPendingToolCalls,
  maybeCrashAfterToolStart,
  PENDING_TOOL_CALLS_VERSION,
  readPendingToolCallEvidence,
  serializePendingToolCallResultLine,
  serializePendingToolCallStartLine,
} from "./pending-tool-calls";

/**
 * `pending-tool-calls.jsonl` acceptance (`docs/51-6` §4, §5.2, §7.2).
 *
 * Every case redirects `HARUYUKI_HOME` at a throwaway directory: that is the
 * contract's only sanctioned way to relocate user-level harness state, and the
 * reason the path helpers resolve at call time.
 */

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let homeDir = "";

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "haruyuki-pending-tool-calls-"));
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
      `[pending-tool-calls.test] could not remove ${homeDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
});

const startEntry = {
  runId: "run-1",
  toolCallId: "call-1",
  toolName: "Bash",
  conversationId: "conv-1",
  agentId: "agent-1",
};

function readLines(): Array<Record<string, unknown>> {
  const raw = readFileSync(getPendingToolCallsPath(), "utf-8");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("line format and append order", () => {
  test("a start row carries the §4.2 keys and a UTC timestamp", async () => {
    await appendPendingToolCallStart(startEntry);

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      v: PENDING_TOOL_CALLS_VERSION,
      kind: "start",
      runId: "run-1",
      toolCallId: "call-1",
      toolName: "Bash",
      conversationId: "conv-1",
      agentId: "agent-1",
    });
    expect(lines[0]?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  });

  test("a result row carries the outcome and finishedAt", async () => {
    await appendPendingToolCallStart(startEntry);
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-1",
      outcome: "ok",
    });

    const lines = readLines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({
      v: 1,
      kind: "result",
      runId: "run-1",
      toolCallId: "call-1",
      outcome: "ok",
    });
    expect(lines[1]?.finishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  });

  test("appends preserve order, and the last result for an id wins", async () => {
    await appendPendingToolCallStart(startEntry);
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-1",
      outcome: "error",
    });
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-1",
      outcome: "denied",
    });

    expect(
      readLines().map((line) => `${line.kind}:${line.outcome ?? ""}`),
    ).toEqual(["start:", "result:error", "result:denied"]);

    const evidence = readPendingToolCallEvidence();
    expect(evidence.results.get("call-1")?.outcome).toBe("denied");
    expect(evidence.starts.get("call-1")?.toolName).toBe("Bash");
    expect(evidence.badLineCount).toBe(0);
    expect(evidence.unreadable).toBe(false);
  });
});

describe("tolerant read", () => {
  test("a missing file is empty evidence, not an unreadable one", () => {
    const evidence = readPendingToolCallEvidence("conv-1");
    expect(evidence.starts.size).toBe(0);
    expect(evidence.results.size).toBe(0);
    expect(evidence.badLineCount).toBe(0);
    expect(evidence.unreadable).toBe(false);
    // …but it is "no evidence at all": recovery must treat it as unknown (§4.4
    // + the R11 ruling), which `buildPendingToolCallRecoveryDecisions` does.
    expect(evidence.exists).toBe(false);
  });

  test("damaged and unknown-version rows are skipped and counted", async () => {
    await appendPendingToolCallStart(startEntry);
    const valid = readFileSync(getPendingToolCallsPath(), "utf-8");
    writeFileSync(
      getPendingToolCallsPath(),
      `${valid}not json\n{"v":2,"kind":"start","toolCallId":"future"}\n{"v":1,"kind":"result","runId":"run-1","toolCallId":"call-1","outcome":"ok","finishedAt":"2026-11-14T00:00:00.000Z"}\n`,
    );

    const evidence = readPendingToolCallEvidence();
    // Both the unparseable row and the unknown version are "unknown evidence".
    expect(evidence.badLineCount).toBe(2);
    expect(evidence.starts.get("call-1")?.toolCallId).toBe("call-1");
    expect(evidence.results.get("call-1")?.outcome).toBe("ok");
    // Any damaged row makes every verdict conservative (deny).
    expect(classifyPendingToolCall(evidence, "call-1")).toBe("started");
    expect(classifyPendingToolCall(evidence, "never-seen")).toBe("started");
  });

  test("an unreadable ledger treats every call as started and warns", () => {
    mkdirSync(getPendingToolCallsPath(), { recursive: true });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const evidence = readPendingToolCallEvidence("conv-1");
      expect(evidence.unreadable).toBe(true);
      // The file is there; it is the read that failed.
      expect(evidence.exists).toBe(true);
      expect(evidence.starts.size).toBe(0);
      expect(classifyPendingToolCall(evidence, "call-1")).toBe("started");
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("a conversation filter keeps only its own starts and their results", async () => {
    await appendPendingToolCallStart(startEntry);
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-1",
      outcome: "ok",
    });
    await appendPendingToolCallStart({
      ...startEntry,
      toolCallId: "call-2",
      conversationId: "conv-2",
    });
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-2",
      outcome: "error",
    });

    const own = readPendingToolCallEvidence("conv-1");
    expect([...own.starts.keys()]).toEqual(["call-1"]);
    expect([...own.results.keys()]).toEqual(["call-1"]);

    const all = readPendingToolCallEvidence();
    expect([...all.starts.keys()]).toEqual(["call-1", "call-2"]);
  });
});

describe("three-way classification", () => {
  test("start + result is completed", async () => {
    await appendPendingToolCallStart(startEntry);
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-1",
      outcome: "ok",
    });

    const evidence = readPendingToolCallEvidence("conv-1");
    expect(classifyPendingToolCall(evidence, "call-1")).toBe("completed");
    expect(
      createPendingToolCallEvidenceLookup(evidence).outcome("call-1"),
    ).toBe("ok");
  });

  test("start without result is started", async () => {
    await appendPendingToolCallStart(startEntry);
    expect(
      classifyPendingToolCall(readPendingToolCallEvidence("conv-1"), "call-1"),
    ).toBe("started");
  });

  test("no evidence at all is unstarted", () => {
    expect(
      classifyPendingToolCall(readPendingToolCallEvidence("conv-1"), "call-1"),
    ).toBe("unstarted");
  });

  test("a denial result without a start stays unstarted", async () => {
    // The live path writes `denied` rows for rejected calls that never started
    // (§4.4 keys the verdict on the start row), so this must not deny a call
    // that simply had nothing to execute.
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-denied",
      outcome: "denied",
    });
    expect(
      classifyPendingToolCall(
        readPendingToolCallEvidence("conv-1"),
        "call-denied",
      ),
    ).toBe("unstarted");
  });
});

describe("4 KiB unlock/lock boundary", () => {
  async function holdLedgerLock() {
    mkdirSync(getListenerStateDir(), { recursive: true });
    const release = await tryAcquireFileLock(
      `${getPendingToolCallsPath()}.lock`,
      { timeoutMs: 1_000, reapOnlyDeadOwner: true },
    );
    if (!release) throw new Error("could not acquire the test lock");
    return release;
  }

  test("a line at the limit appends without taking the lock", async () => {
    const release = await holdLedgerLock();
    try {
      // A held lock would make a locked append time out, so success proves the
      // unlocked branch was taken.
      await appendPendingToolCallStart(startEntry, {
        maxUnlockedLineBytes: Buffer.byteLength(
          serializePendingToolCallStartLine(startEntry),
          "utf8",
        ),
        lockTimeoutMs: 50,
      });
      expect(readLines()).toHaveLength(1);
    } finally {
      await release();
    }
  });

  test("a line one byte over the limit must take the lock", async () => {
    const release = await holdLedgerLock();
    try {
      await expect(
        appendPendingToolCallResult(
          { runId: "run-1", toolCallId: "call-1", outcome: "ok" },
          {
            maxUnlockedLineBytes:
              Buffer.byteLength(
                serializePendingToolCallResultLine({
                  runId: "run-1",
                  toolCallId: "call-1",
                  outcome: "ok",
                }),
                "utf8",
              ) - 1,
            lockTimeoutMs: 50,
          },
        ),
      ).rejects.toThrow(/File lock timeout/);
      expect(() => readLines()).toThrow();
    } finally {
      await release();
    }
  });
});

describe("crash injection and cleanup", () => {
  test("the debug crash hook is a no-op unless its env var is set", () => {
    expect(process.env.HARUYUKI_DEBUG_CRASH_AFTER_TOOL_START).not.toBe("1");
    expect(() => maybeCrashAfterToolStart()).not.toThrow();
  });

  test("a crash after the start write still leaves the intent row", async () => {
    const crash = new Error("simulated crash after start");
    await expect(
      appendPendingToolCallStart(startEntry, {
        crashAfterWrite: () => {
          throw crash;
        },
      }),
    ).rejects.toThrow("simulated crash after start");

    const evidence = readPendingToolCallEvidence("conv-1");
    expect(evidence.starts.has("call-1")).toBe(true);
    expect(evidence.results.size).toBe(0);
    expect(classifyPendingToolCall(evidence, "call-1")).toBe("started");
  });

  test("forget removes one conversation's start and result rows only", async () => {
    await appendPendingToolCallStart(startEntry);
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-1",
      outcome: "ok",
    });
    await appendPendingToolCallStart({
      ...startEntry,
      toolCallId: "call-2",
      conversationId: "conv-2",
    });
    await appendPendingToolCallResult({
      runId: "run-1",
      toolCallId: "call-2",
      outcome: "error",
    });

    await forgetPendingToolCalls("conv-1");

    expect(readLines().map((line) => line.toolCallId)).toEqual([
      "call-2",
      "call-2",
    ]);
    expect([...readPendingToolCallEvidence("conv-1").starts.keys()]).toEqual(
      [],
    );
    expect([...readPendingToolCallEvidence("conv-2").starts.keys()]).toEqual([
      "call-2",
    ]);
  });

  test("forget is a no-op when no ledger exists", async () => {
    await expect(forgetPendingToolCalls("conv-1")).resolves.toBeUndefined();
  });
});
