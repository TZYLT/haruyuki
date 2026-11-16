import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessageWithReason } from "./inbound-queue";
import {
  cleanupStaleInputDispositionTemps,
  type InputDispositionDocument,
  type InputDispositionEntry,
  persistInboundInput,
  type ReplayInputDispositionsDeps,
  readInputDispositions,
  removeInputDispositionEntry,
  replayInputDispositions,
} from "./input-disposition";
import { createRuntime } from "./lifecycle";
import {
  getInputDispositionPath,
  getListenerStateDir,
} from "./listener-state-paths";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerRuntime,
} from "./types";

/**
 * Startup replay (`docs/51-6` §3.3/§3.4/§3.6, §5.2, §7.2).
 *
 * Every case points `HARUYUKI_HOME` at a throwaway directory. Replay is called
 * directly against a real listener runtime: hidden/existence lookups and the
 * pump are injected, while enqueue stays the production
 * `enqueueInboundUserMessageWithReason`, so the queue assertions are real.
 */

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let homeDir = "";

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "haruyuki-input-replay-"));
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
    // A leaked handle must not red an otherwise passing case; surface it.
    console.warn(
      `[input-disposition-replay.test] could not remove ${homeDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
});

function contentInput(
  conversationId: string,
  clientMessageId: string | undefined,
  content = "hello",
  agentId = "agent-replay",
): IncomingMessage {
  return {
    type: "message",
    agentId,
    conversationId,
    messages: [
      {
        role: "user",
        content,
        ...(clientMessageId ? { client_message_id: clientMessageId } : {}),
      },
    ],
  } as IncomingMessage;
}

function makeEntry(
  overrides: Partial<InputDispositionEntry> = {},
): InputDispositionEntry {
  return {
    conversationId: "conv-replay",
    agentId: "agent-replay",
    batchId: "cm-manual",
    clientMessageId: "cm-manual",
    messages: [{ role: "user", content: "hello" }],
    receivedAt: new Date().toISOString(),
    ...overrides,
  };
}

function writeLedger(entries: InputDispositionEntry[]): void {
  mkdirSync(getListenerStateDir(), { recursive: true });
  writeFileSync(
    getInputDispositionPath(),
    JSON.stringify({ v: 1, entries } satisfies InputDispositionDocument),
  );
}

function readLedger(): InputDispositionDocument {
  return JSON.parse(
    readFileSync(getInputDispositionPath(), "utf-8"),
  ) as InputDispositionDocument;
}

function readEntries(): InputDispositionEntry[] {
  try {
    return readLedger().entries;
  } catch {
    return [];
  }
}

interface ReplayHarness {
  listener: ListenerRuntime;
  deps: ReplayInputDispositionsDeps;
  pumped: ConversationRuntime[];
  runtimeRequests: Array<{ agentId: string; conversationId: string }>;
}

function createReplayHarness(
  options: {
    hidden?: string[];
    missing?: string[];
    enqueue?: ReplayInputDispositionsDeps["enqueue"];
    warn?: (message: string) => void;
  } = {},
): ReplayHarness {
  const listener = createRuntime();
  const pumped: ConversationRuntime[] = [];
  const runtimeRequests: Array<{ agentId: string; conversationId: string }> =
    [];
  const deps: ReplayInputDispositionsDeps = {
    isHiddenConversation: async (conversationId) =>
      options.hidden?.includes(conversationId) ?? false,
    conversationExists: async (conversationId) =>
      !(options.missing?.includes(conversationId) ?? false),
    getConversationRuntime: (agentId, conversationId) => {
      runtimeRequests.push({ agentId, conversationId });
      return getOrCreateScopedRuntime(listener, agentId, conversationId);
    },
    enqueue: options.enqueue ?? enqueueInboundUserMessageWithReason,
    scheduleQueuePump: (conversationRuntime) =>
      pumped.push(conversationRuntime),
    warn: options.warn ?? (() => {}),
  };
  return { listener, deps, pumped, runtimeRequests };
}

describe("ledger readers", () => {
  test("an unparseable document is archived and read as empty", () => {
    mkdirSync(getListenerStateDir(), { recursive: true });
    writeFileSync(getInputDispositionPath(), '{"v":1,"entries":[');

    expect(readInputDispositions()).toEqual([]);
    expect(
      readdirSync(getListenerStateDir()).filter((name) =>
        name.includes(".corrupt-"),
      ),
    ).toHaveLength(1);
  });

  test("removing one entry by key leaves the other on disk", async () => {
    await persistInboundInput(contentInput("conv-replay", "cm-a"));
    await persistInboundInput(contentInput("conv-replay", "cm-b"));

    await removeInputDispositionEntry("conv-replay", "cm-a");

    expect(readEntries().map((entry) => entry.batchId)).toEqual(["cm-b"]);
  });
});

describe("replayInputDispositions", () => {
  test("a ledger entry is enqueued once and removed", async () => {
    expect(
      (await persistInboundInput(contentInput("conv-replay", "cm-replay"))).ok,
    ).toBe(true);
    const harness = createReplayHarness();

    const result = await replayInputDispositions(
      harness.listener,
      harness.deps,
    );

    expect(result).toEqual({ ok: true, replayed: 1, discarded: 0, kept: 0 });
    expect(harness.pumped).toHaveLength(1);
    const scoped = harness.pumped[0];
    expect(scoped?.queueRuntime.length).toBe(1);
    expect(scoped?.queueRuntime.items[0]).toMatchObject({
      kind: "message",
      clientMessageId: "cm-replay",
      conversationId: "conv-replay",
    });
    expect(readEntries()).toEqual([]);
    // §3.3.4: an empty document is kept, never deleted.
    expect(existsSync(getInputDispositionPath())).toBe(true);
  });

  test("a key already in the queue is removed without a second enqueue", async () => {
    const incoming = contentInput("conv-replay", "cm-dupe");
    expect((await persistInboundInput(incoming)).ok).toBe(true);
    const harness = createReplayHarness();
    const scoped = getOrCreateScopedRuntime(
      harness.listener,
      "agent-replay",
      "conv-replay",
    );
    expect(
      enqueueInboundUserMessageWithReason(scoped, incoming, "cm-dupe").ok,
    ).toBe(true);

    const result = await replayInputDispositions(
      harness.listener,
      harness.deps,
    );

    expect(scoped.queueRuntime.length).toBe(1);
    expect(result).toEqual({ ok: true, replayed: 0, discarded: 1, kept: 0 });
    expect(readEntries()).toEqual([]);
  });

  test("an entry pointing at a hidden conversation is discarded and creates nothing", async () => {
    expect(
      (await persistInboundInput(contentInput("conv-hidden", "cm-hidden"))).ok,
    ).toBe(true);
    const harness = createReplayHarness({ hidden: ["conv-hidden"] });

    const result = await replayInputDispositions(
      harness.listener,
      harness.deps,
    );

    expect(result).toEqual({ ok: true, replayed: 0, discarded: 1, kept: 0 });
    expect(harness.pumped).toHaveLength(0);
    // The §51-5 guard must not create the conversation or its runtime.
    expect(harness.runtimeRequests).toHaveLength(0);
    expect(harness.listener.conversationRuntimes.size).toBe(0);
    expect(readEntries()).toEqual([]);
  });

  test("an entry whose conversation is gone is discarded and creates nothing", async () => {
    expect(
      (await persistInboundInput(contentInput("conv-gone", "cm-gone"))).ok,
    ).toBe(true);
    const harness = createReplayHarness({ missing: ["conv-gone"] });

    const result = await replayInputDispositions(
      harness.listener,
      harness.deps,
    );

    expect(result).toEqual({ ok: true, replayed: 0, discarded: 1, kept: 0 });
    expect(harness.pumped).toHaveLength(0);
    expect(harness.runtimeRequests).toHaveLength(0);
    expect(harness.listener.conversationRuntimes.size).toBe(0);
    expect(readEntries()).toEqual([]);
  });

  test("a refused enqueue keeps the entry and bumps attempts", async () => {
    expect(
      (await persistInboundInput(contentInput("conv-replay", "cm-blocked"))).ok,
    ).toBe(true);
    const harness = createReplayHarness();
    const scoped = getOrCreateScopedRuntime(
      harness.listener,
      "agent-replay",
      "conv-replay",
    );
    // Barrier items fill the queue to its hard ceiling, so the replayed
    // content enqueue is genuinely refused (same shape as the ack path).
    for (let index = 0; index < 300; index += 1) {
      expect(
        scoped.queueRuntime.enqueue({
          kind: "approval_result",
          source: "system",
          text: `parked-${index}`,
        } as Parameters<typeof scoped.queueRuntime.enqueue>[0]),
      ).not.toBeNull();
    }

    const first = await replayInputDispositions(harness.listener, harness.deps);
    expect(first).toEqual({ ok: true, replayed: 0, discarded: 0, kept: 1 });
    expect(readEntries()).toHaveLength(1);
    expect(readEntries()[0]?.attempts).toBe(1);

    const second = await replayInputDispositions(
      harness.listener,
      harness.deps,
    );
    expect(second).toEqual({ ok: true, replayed: 0, discarded: 0, kept: 1 });
    expect(readEntries()).toHaveLength(1);
    expect(readEntries()[0]?.attempts).toBe(2);
  });

  test("an entry with no content is kept, never silently dropped", async () => {
    writeLedger([
      makeEntry({
        batchId: "cm-empty",
        clientMessageId: "cm-empty",
        messages: [],
      }),
    ]);
    const harness = createReplayHarness();

    const result = await replayInputDispositions(
      harness.listener,
      harness.deps,
    );

    expect(result).toEqual({ ok: true, replayed: 0, discarded: 0, kept: 1 });
    expect(harness.pumped).toHaveLength(0);
    expect(readEntries()[0]?.attempts).toBe(1);
  });

  test("a document over the cap is reported and left untouched", async () => {
    writeLedger([
      makeEntry({ messages: [{ role: "user", content: "x".repeat(2_048) }] }),
    ]);
    const before = readFileSync(getInputDispositionPath(), "utf-8");
    const harness = createReplayHarness();

    // Test-only cap override: the production ceiling is 128 MiB and the test
    // must not materialise it (`docs/51-6` §3.4).
    const result = await replayInputDispositions(harness.listener, {
      ...harness.deps,
      maxDocumentBytes: 1_024,
    });

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toBe(
      "listener_state_document_too_large",
    );
    expect(result.ok ? -1 : result.kept).toBe(0);
    expect(harness.pumped).toHaveLength(0);
    // No cleanup, no archive: the operator decides what happens to the data.
    expect(readFileSync(getInputDispositionPath(), "utf-8")).toBe(before);
    expect(readEntries()).toHaveLength(1);
  });

  test("only .input-disposition.*.tmp older than 24h is removed at startup", async () => {
    const directory = getListenerStateDir();
    mkdirSync(directory, { recursive: true });
    const stale = join(directory, ".input-disposition.json.1.stale.tmp");
    const fresh = join(directory, ".input-disposition.json.2.fresh.tmp");
    const foreign = join(directory, ".other-ledger.3.stale.tmp");
    const wrongSuffix = join(directory, ".input-disposition.json.4.stale.log");
    for (const file of [stale, fresh, foreign, wrongSuffix]) {
      writeFileSync(file, "x");
    }
    const old = new Date(Date.now() - 25 * 60 * 60 * 1_000);
    for (const file of [stale, foreign, wrongSuffix]) {
      utimesSync(file, old, old);
    }
    const harness = createReplayHarness();

    expect(
      await replayInputDispositions(harness.listener, harness.deps),
    ).toEqual({ ok: true, replayed: 0, discarded: 0, kept: 0 });

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(foreign)).toBe(true);
    expect(existsSync(wrongSuffix)).toBe(true);
  });

  test("an orphaned pending-tool-calls temp is swept too", async () => {
    // §2 lists `.pending-tool-calls.<pid>.<rand>.tmp` as a temp class the
    // startup sweep recognises. `writeLinesAtomically` leaves one behind when a
    // crash or a failed rename interrupts the rewrite, and nothing else ever
    // removes it, so the directory grew one file per occurrence.
    const directory = getListenerStateDir();
    mkdirSync(directory, { recursive: true });
    const stale = join(directory, ".pending-tool-calls.jsonl.1.stale.tmp");
    const fresh = join(directory, ".pending-tool-calls.jsonl.2.fresh.tmp");
    writeFileSync(stale, "x");
    writeFileSync(fresh, "x");
    const old = new Date(Date.now() - 25 * 60 * 60 * 1_000);
    utimesSync(stale, old, old);
    const harness = createReplayHarness();

    await replayInputDispositions(harness.listener, harness.deps);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe("crash matrix rows for input-disposition", () => {
  test("rename after, before ack: the next start enqueues the entry", async () => {
    // The ledger write happened; the process died before the ack, so nothing
    // was ever queued. On restart the entry is the only evidence.
    expect(
      (await persistInboundInput(contentInput("conv-replay", "cm-pre-ack"))).ok,
    ).toBe(true);
    expect(readEntries()).toHaveLength(1);
    const harness = createReplayHarness();

    const result = await replayInputDispositions(
      harness.listener,
      harness.deps,
    );

    expect(result).toEqual({ ok: true, replayed: 1, discarded: 0, kept: 0 });
    expect(harness.pumped[0]?.queueRuntime.length).toBe(1);
    expect(readEntries()).toEqual([]);
  });

  test("ack after, before enqueue: the next start enqueues the entry", async () => {
    // No client message id (the ack path mints one), so replay must use the
    // persisted batchId as both the fallback queue id and the removal key.
    const persisted = await persistInboundInput(
      contentInput("conv-replay", undefined),
    );
    expect(persisted.ok).toBe(true);
    const key = persisted.ok ? persisted.entry.batchId : "";
    expect(key).toMatch(/^batch-/);
    const harness = createReplayHarness();

    const result = await replayInputDispositions(
      harness.listener,
      harness.deps,
    );

    expect(result).toEqual({ ok: true, replayed: 1, discarded: 0, kept: 0 });
    expect(harness.pumped[0]?.queueRuntime.length).toBe(1);
    expect(harness.pumped[0]?.queueRuntime.items[0]?.clientMessageId).toBe(key);
    expect(readEntries()).toEqual([]);
  });
});

describe("cleanupStaleInputDispositionTemps", () => {
  test("a missing state directory is not an error", () => {
    expect(cleanupStaleInputDispositionTemps()).toBe(0);
  });
});

describe("replay preserves the turn envelope", () => {
  test("a replayed process-owned turn keeps the flags it was accepted with", async () => {
    // The OpenAI HTTP bridge queues `noCoalesce` + `processOwnedTurn` turns and
    // settles them from in-process observers. A replay that keeps only
    // `messages` drops both flags: `resolveQueuePumpTransport` then looks for a
    // subscriber that never attaches and the HTTP request hangs, and a
    // coalesced batch strands the second observer.
    const incoming = {
      ...contentInput("conv-replay", "cm-http"),
      noCoalesce: true,
      processOwnedTurn: true,
      excludeInteractiveTools: true,
      responseFormat: { type: "json_object" },
    } as IncomingMessage;
    expect((await persistInboundInput(incoming)).ok).toBe(true);
    const harness = createReplayHarness();

    await replayInputDispositions(harness.listener, harness.deps);

    const scoped = harness.pumped[0];
    expect(scoped).toBeDefined();
    const replayed = scoped
      ? [...scoped.queuedMessagesByItemId.values()][0]
      : null;
    expect(replayed).toMatchObject({
      noCoalesce: true,
      processOwnedTurn: true,
      excludeInteractiveTools: true,
      responseFormat: { type: "json_object" },
    });
  });
});
