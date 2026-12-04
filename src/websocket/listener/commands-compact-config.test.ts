/**
 * `/compact config` over the listener's agent management commands.
 *
 * The frozen TUI stores compaction configuration on the agent record and edits
 * it through a single `agents.update` patch: `mode` (the local backend runs
 * `sliding_window` only) and `sliding_window_percentage`, its compression rate.
 * The engine has no separate compaction-settings command family, and it should
 * not grow one: `agent_retrieve` / `agent_update` already read and write exactly
 * what the settings page needs, with the same request-id correlation every other
 * command uses. This file pins the whole loop a GUI settings page depends on:
 *
 *   read -> PATCH (mode and/or rate) -> read back -> proof the next real
 *   `prepareCompaction` cuts at the new rate.
 *
 * Everything runs on synthetic state in a temporary harness root. The summarizer
 * provider call is the single injected dependency, so no provider, network, or
 * real user home is touched.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type WebSocket from "ws";
import type { ConversationMessageCreateBody } from "@/backend";
import { __testSetBackend } from "@/backend";
import type {
  HeadlessTurnExecutor,
  HeadlessTurnExecutorInput,
} from "@/backend/dev/headless-turn-executor";
import { LOCAL_DEFAULT_SLIDING_WINDOW_PERCENTAGE } from "@/backend/local/compaction";
import type {
  CompactionPreview,
  CompactUsage,
} from "@/backend/local/compaction-preview";
import {
  type CompactionSummarizeResult,
  prepareCompaction as prepareCompactionRun,
} from "@/backend/local/compaction-run";
import { LocalBackend } from "@/backend/local/local-backend";
import type { LocalMessage } from "@/backend/local/local-message";
import type { LocalAgentRecord } from "@/backend/local/local-store";
import type { LocalTopicMarker } from "@/backend/local/topic-compaction";
import { settingsManager } from "@/settings-manager";
import type {
  AgentRetrieveCommand,
  AgentUpdateCommand,
} from "@/types/protocol_v2";
import { handleAgentConversationManagementCommand } from "@/websocket/listener/commands/agents-conversations";
import type { SafeSocketSend } from "@/websocket/listener/commands/types";
import {
  isAgentRetrieveCommand,
  isAgentUpdateCommand,
} from "@/websocket/listener/protocol-inbound";

const temporaryDirectories: string[] = [];
const originalHome = process.env.HOME;
const originalHaruyukiHome = process.env.HARUYUKI_HOME;
let testHome: string;

async function createStorageDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "compact-config-storage-"));
  temporaryDirectories.push(directory);
  return directory;
}

beforeEach(async () => {
  testHome = await createStorageDirectory();
  process.env.HOME = testHome;
  process.env.HARUYUKI_HOME = testHome;
  await settingsManager.reset();
  await settingsManager.initialize();
});

afterEach(async () => {
  __testSetBackend(null);
  await settingsManager.reset();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = originalHaruyukiHome;
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

// --- protocol client -------------------------------------------------------

interface ResponseFrame {
  type: string;
  request_id: string;
  success: boolean;
  agent: Record<string, unknown> | null;
  error?: string;
}

interface ProtocolClient {
  send(
    command: AgentRetrieveCommand | AgentUpdateCommand,
  ): Promise<ResponseFrame>;
}

/**
 * The smallest faithful client: the handler only ever answers through
 * `safeSocketSend`, so a recorder is the whole transport.
 */
function protocolClient(): ProtocolClient {
  const frames: ResponseFrame[] = [];
  const safeSocketSend: SafeSocketSend = (_socket, payload) => {
    frames.push(payload as ResponseFrame);
    return true;
  };
  return {
    async send(command) {
      await handleAgentConversationManagementCommand(
        command,
        {} as WebSocket,
        safeSocketSend,
      );
      const frame = frames.at(-1);
      if (!frame) throw new Error("the handler answered with no frame");
      return frame;
    },
  };
}

function updateCommand(
  agentId: string,
  compactionSettings: Record<string, unknown>,
  requestId: string,
): AgentUpdateCommand {
  return {
    type: "agent_update",
    request_id: requestId,
    agent_id: agentId,
    body: { compaction_settings: compactionSettings },
  } as AgentUpdateCommand;
}

function retrieveCommand(
  agentId: string,
  requestId: string,
): AgentRetrieveCommand {
  return { type: "agent_retrieve", request_id: requestId, agent_id: agentId };
}

// --- backend fixture -------------------------------------------------------

function oneTurnExecutor(): HeadlessTurnExecutor {
  return {
    async execute(_input: HeadlessTurnExecutorInput) {
      const chunks: LettaStreamingResponse[] = [
        {
          message_type: "assistant_message",
          content: [{ type: "text", text: "ok" }],
        } as LettaStreamingResponse,
        {
          message_type: "stop_reason",
          stop_reason: "end_turn",
        } as LettaStreamingResponse,
      ];
      return {
        controller: new AbortController(),
        async *[Symbol.asyncIterator]() {
          for (const chunk of chunks) yield chunk;
        },
      } as never;
    },
  };
}

/** About 100 tokens per turn, so a rate change moves the token cut visibly. */
function turnContent(label: string): string {
  return `${label} ${"x".repeat(400)}`;
}

interface Fixture {
  backend: LocalBackend;
  storageDir: string;
  agentId: string;
  conversationId: string;
  sendTurn(content: string): Promise<void>;
}

async function fixture(input: {
  turns: number;
  /** Turn numbers after which a topic marker is written. */
  markersAfter?: readonly number[];
}): Promise<Fixture> {
  const storageDir = await createStorageDirectory();
  const backend = new LocalBackend({
    storageDir,
    executor: oneTurnExecutor(),
    memfsEnabled: false,
  });
  __testSetBackend(backend);
  const agent = await backend.createAgent({
    name: "Compact Config",
    model: "openai/gpt-5.5",
    model_settings: {
      provider_type: "openai",
      context_window_limit: 2_000,
    },
  } as never);
  const conversation = await backend.createConversation({
    agent_id: agent.id,
  } as never);
  const result: Fixture = {
    backend,
    storageDir,
    agentId: agent.id,
    conversationId: conversation.id,
    async sendTurn(content) {
      const stream = await backend.createConversationMessageStream(
        conversation.id,
        {
          agent_id: agent.id,
          messages: [{ role: "user", content: turnContent(content) }],
        } as ConversationMessageCreateBody,
      );
      for await (const _chunk of stream) {
        // Drain: the turn only has to land in the transcript.
      }
    },
  };
  for (let turn = 1; turn <= input.turns; turn += 1) {
    await result.sendTurn(`turn ${turn}`);
    if (input.markersAfter?.includes(turn)) {
      backend.markTopic({
        conversationId: conversation.id,
        agentId: agent.id,
        title: `Topic after turn ${turn}`,
        createdBy: "user",
      });
    }
  }
  return result;
}

/** The backend's read-only compaction ports, as `prepareCompaction` uses them. */
interface BackendInternals {
  topicTrimPorts(): {
    listMessages(conversationId: string, agentId: string): LocalMessage[];
    readMarkers(conversationId: string, agentId: string): LocalTopicMarker[];
    compactionSettings(
      conversationId: string,
      agentId: string,
    ): { slidingWindowPercentage: number };
  };
  frozenAgentForConversation(
    conversationId: string,
    agentId: string,
  ): LocalAgentRecord;
}

const SYNTHETIC_USAGE: CompactUsage = {
  promptTokens: 0,
  cachedInputTokens: 0,
  completionTokens: 0,
  wallMs: 0,
};

function syntheticSummary(messages: LocalMessage[]): CompactionSummarizeResult {
  const first = messages[0];
  return {
    topics: first
      ? [
          {
            title: "Synthetic topic",
            startMessageId: first.id,
            section: "Synthetic section",
          },
        ]
      : [],
    overview: {
      restricted: { open: "", errors: "", relationship: "", memoryIndex: "" },
      narrative: "",
    },
    degraded: null,
    usage: { ...SYNTHETIC_USAGE },
  };
}

/**
 * Run the real prepare against the backend's real ports, with only the provider
 * call replaced. `prepareCompaction` is the same production composition (ports
 * then run); the injection point is the one dependency that costs money.
 */
function prepareWithSyntheticSummarizer(
  f: Fixture,
): Promise<CompactionPreview> {
  const internals = f.backend as unknown as BackendInternals;
  const ports = internals.topicTrimPorts();
  return prepareCompactionRun(
    {
      listMessages: ports.listMessages,
      readMarkers: ports.readMarkers,
      compactionSettings: ports.compactionSettings,
      storageDir: f.storageDir,
      frozenAgent: (conversationId, agentId) =>
        internals.frozenAgentForConversation(conversationId, agentId),
      summarize: async (input) =>
        syntheticSummary(
          ports.listMessages(input.conversationId, input.agentId),
        ),
    },
    { conversationId: f.conversationId, agentId: f.agentId },
  );
}

/** The stored compaction settings, as the caller's own write would read back. */
function storedCompactionSettings(
  frame: ResponseFrame,
): Record<string, unknown> | undefined {
  const settings = frame.agent?.compaction_settings;
  return settings === null || typeof settings !== "object"
    ? undefined
    : (settings as Record<string, unknown>);
}

async function storedAgentRecord(
  storageDir: string,
  agentId: string,
): Promise<Record<string, unknown>> {
  const agentsDirectory = join(storageDir, "agents");
  for (const name of await readdir(agentsDirectory)) {
    if (!name.endsWith(".json")) continue;
    const record = JSON.parse(
      await readFile(join(agentsDirectory, name), "utf8"),
    ) as Record<string, unknown>;
    if (record.id === agentId) return record;
  }
  throw new Error(`no agent record for ${agentId} on disk`);
}

// --- read and write --------------------------------------------------------

describe("compaction config read and write", () => {
  test("an agent that was never configured reads back without the field", async () => {
    const f = await fixture({ turns: 0 });
    const client = protocolClient();

    const reply = await client.send(retrieveCommand(f.agentId, "read-1"));
    expect(reply).toMatchObject({
      type: "agent_retrieve_response",
      request_id: "read-1",
      success: true,
    });
    expect(reply.agent?.compaction_settings).toBeUndefined();
  });

  test("a mode-and-rate patch reads back from the response and the disk", async () => {
    const f = await fixture({ turns: 0 });
    const client = protocolClient();

    const written = await client.send(
      updateCommand(
        f.agentId,
        { mode: "sliding_window", sliding_window_percentage: 0.42 },
        "write-1",
      ),
    );
    expect(written).toMatchObject({
      type: "agent_update_response",
      request_id: "write-1",
      success: true,
    });
    expect(storedCompactionSettings(written)).toMatchObject({
      mode: "sliding_window",
      sliding_window_percentage: 0.42,
    });

    const reread = await client.send(retrieveCommand(f.agentId, "read-2"));
    expect(reread.request_id).toBe("read-2");
    expect(storedCompactionSettings(reread)).toMatchObject({
      mode: "sliding_window",
      sliding_window_percentage: 0.42,
    });

    // The rate lives in this harness root's own agent record, which is what a
    // different root cannot see and what a restarted engine reloads.
    const record = await storedAgentRecord(f.storageDir, f.agentId);
    expect(record.compaction_settings).toMatchObject({
      mode: "sliding_window",
      sliding_window_percentage: 0.42,
    });
  });

  test("a mode-only patch keeps the rate the user set", async () => {
    const f = await fixture({ turns: 0 });
    const client = protocolClient();
    await client.send(
      updateCommand(
        f.agentId,
        { mode: "sliding_window", sliding_window_percentage: 0.42 },
        "write-1",
      ),
    );

    const modeOnly = await client.send(
      updateCommand(f.agentId, { mode: "sliding_window" }, "write-2"),
    );
    expect(modeOnly.success).toBe(true);
    expect(storedCompactionSettings(modeOnly)).toMatchObject({
      mode: "sliding_window",
      sliding_window_percentage: 0.42,
    });

    const reread = await client.send(retrieveCommand(f.agentId, "read-1"));
    expect(storedCompactionSettings(reread)).toMatchObject({
      mode: "sliding_window",
      sliding_window_percentage: 0.42,
    });
  });
});

// --- rejection and failure -------------------------------------------------

describe("compaction config rejection and failure", () => {
  test("the inbound guards accept exactly the frames this file sends", () => {
    expect(
      isAgentUpdateCommand(
        updateCommand("agent-1", { mode: "sliding_window" }, "g-1"),
      ),
    ).toBe(true);
    expect(isAgentRetrieveCommand(retrieveCommand("agent-1", "g-2"))).toBe(
      true,
    );

    // A frame without a body or with a non-string target never reaches the
    // handler, so a malformed settings request is refused at the protocol edge.
    expect(
      isAgentUpdateCommand({ type: "agent_update", request_id: "g-3" }),
    ).toBe(false);
    expect(
      isAgentUpdateCommand({
        type: "agent_update",
        request_id: "g-4",
        agent_id: 7,
        body: {},
      }),
    ).toBe(false);
    expect(
      isAgentRetrieveCommand({ type: "agent_retrieve", request_id: "g-5" }),
    ).toBe(false);
  });

  test("every mode the local backend cannot run is refused and changes nothing", async () => {
    const f = await fixture({ turns: 0 });
    const client = protocolClient();
    await client.send(
      updateCommand(
        f.agentId,
        { mode: "sliding_window", sliding_window_percentage: 0.42 },
        "write-1",
      ),
    );

    let request = 0;
    for (const mode of [
      "all",
      "self_compact_all",
      "self_compact_sliding_window",
    ]) {
      request += 1;
      const reply = await client.send(
        updateCommand(f.agentId, { mode }, `refuse-${request}`),
      );
      expect(reply).toMatchObject({
        type: "agent_update_response",
        request_id: `refuse-${request}`,
        success: false,
        agent: null,
      });
      expect(reply.error).toContain(
        'Local backend compaction supports only the "sliding_window" mode',
      );
    }

    const reread = await client.send(retrieveCommand(f.agentId, "read-1"));
    expect(storedCompactionSettings(reread)).toMatchObject({
      mode: "sliding_window",
      sliding_window_percentage: 0.42,
    });
  });

  test("a request for an unknown agent answers its own request id and fails", async () => {
    await fixture({ turns: 0 });
    const client = protocolClient();

    const update = await client.send(
      updateCommand("agent-does-not-exist", { mode: "sliding_window" }, "u-1"),
    );
    expect(update).toMatchObject({
      type: "agent_update_response",
      request_id: "u-1",
      success: false,
      agent: null,
    });
    expect(update.error).toContain("not found");

    const retrieve = await client.send(
      retrieveCommand("agent-does-not-exist", "r-1"),
    );
    expect(retrieve).toMatchObject({
      type: "agent_retrieve_response",
      request_id: "r-1",
      success: false,
      agent: null,
    });
    expect(retrieve.error).toContain("not found");
  });

  test("one harness root cannot read or write another root's agent", async () => {
    const configured = await fixture({ turns: 0 });
    const client = protocolClient();
    await client.send(
      updateCommand(
        configured.agentId,
        { mode: "sliding_window", sliding_window_percentage: 0.42 },
        "write-1",
      ),
    );

    const otherStorage = await createStorageDirectory();
    const otherHome = await createStorageDirectory();
    process.env.HOME = otherHome;
    process.env.HARUYUKI_HOME = otherHome;
    const otherBackend = new LocalBackend({
      storageDir: otherStorage,
      executor: oneTurnExecutor(),
      memfsEnabled: false,
    });
    __testSetBackend(otherBackend);

    const crossRead = await client.send(
      retrieveCommand(configured.agentId, "cross-1"),
    );
    expect(crossRead).toMatchObject({ success: false, agent: null });
    expect(crossRead.error).toContain("not found");

    const crossWrite = await client.send(
      updateCommand(
        configured.agentId,
        { sliding_window_percentage: 0.9 },
        "cross-2",
      ),
    );
    expect(crossWrite).toMatchObject({ success: false, agent: null });
    expect(crossWrite.error).toContain("not found");

    // The original root still owns the original values.
    process.env.HOME = testHome;
    process.env.HARUYUKI_HOME = testHome;
    __testSetBackend(configured.backend);
    const ownRead = await client.send(
      retrieveCommand(configured.agentId, "own-1"),
    );
    expect(storedCompactionSettings(ownRead)).toMatchObject({
      mode: "sliding_window",
      sliding_window_percentage: 0.42,
    });
  });
});

// --- the next prepare uses the stored rate --------------------------------

describe("the next compaction prepare uses the stored rate", () => {
  test("a write between turns moves the block the rate would keep", async () => {
    const f = await fixture({ turns: 6, markersAfter: [2, 4, 6] });
    const client = protocolClient();
    const internals = f.backend as unknown as BackendInternals;

    const portBefore = internals
      .topicTrimPorts()
      .compactionSettings(f.conversationId, f.agentId);
    expect(portBefore.slidingWindowPercentage).toBe(
      LOCAL_DEFAULT_SLIDING_WINDOW_PERCENTAGE,
    );
    const before = await prepareWithSyntheticSummarizer(f);

    // The conversation already has a frozen prefix; compaction settings are not
    // part of it, so a mid-conversation edit is what the next prepare sees.
    const written = await client.send(
      updateCommand(f.agentId, { sliding_window_percentage: 0.9 }, "write-1"),
    );
    expect(written.success).toBe(true);
    expect(
      internals.frozenAgentForConversation(f.conversationId, f.agentId)
        .compaction_settings,
    ).toMatchObject({ sliding_window_percentage: 0.9 });

    const after = await prepareWithSyntheticSummarizer(f);
    expect(
      internals.topicTrimPorts().compactionSettings(f.conversationId, f.agentId)
        .slidingWindowPercentage,
    ).toBe(0.9);
    // The default rate keeps most of the transcript (block 2 of 3); a 90% rate
    // keeps only the newest block. Same messages, same markers: only the stored
    // rate moved, so the preview's default pick is the rate's own cut.
    expect(before.suggestionIndex).toBe(2);
    expect(after.suggestionIndex).toBe(3);
    expect(after.blocks).toHaveLength(3);

    await client.send(
      updateCommand(f.agentId, { sliding_window_percentage: 0.05 }, "write-2"),
    );
    const gentle = await prepareWithSyntheticSummarizer(f);
    expect(gentle.suggestionIndex).toBe(1);
    expect(gentle.suggestionIndex).toBeLessThan(after.suggestionIndex);
  });

  test("current write behaviour for non-finite or out-of-range rates", async () => {
    // These are counter-examples, not endorsements: the engine stores whatever
    // number arrives and only normalizes when a compaction plans. A settings UI
    // owns the range check, so a write here must not silently paper over it.
    const f = await fixture({ turns: 6, markersAfter: [2, 4, 6] });
    const client = protocolClient();
    const internals = f.backend as unknown as BackendInternals;

    const outOfRange = await client.send(
      updateCommand(f.agentId, { sliding_window_percentage: 5 }, "write-1"),
    );
    expect(outOfRange.success).toBe(true);
    expect(storedCompactionSettings(outOfRange)).toMatchObject({
      sliding_window_percentage: 5,
    });

    const clamped = await prepareWithSyntheticSummarizer(f);
    // A rate above 1 normalizes to "compress everything"; the kept region is the
    // newest block, which is the last block of the preview.
    expect(clamped.blocks).toHaveLength(3);
    expect(clamped.suggestionIndex).toBe(3);

    const nonNumeric = await client.send(
      updateCommand(f.agentId, { sliding_window_percentage: "0.5" }, "write-2"),
    );
    expect(nonNumeric.success).toBe(true);
    expect(storedCompactionSettings(nonNumeric)).toMatchObject({
      sliding_window_percentage: "0.5",
    });

    // A non-numeric rate is dropped at plan time; the default rate decides, so
    // the preview lands where an unconfigured agent's would.
    expect(
      internals.topicTrimPorts().compactionSettings(f.conversationId, f.agentId)
        .slidingWindowPercentage,
    ).toBe(LOCAL_DEFAULT_SLIDING_WINDOW_PERCENTAGE);
    const fallenBack = await prepareWithSyntheticSummarizer(f);
    expect(fallenBack.suggestionIndex).toBe(2);
  });
});
