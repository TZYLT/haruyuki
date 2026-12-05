import type WebSocket from "ws";
import type { Backend } from "@/backend";
import { getBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { buildRecallCorpus } from "@/backend/local/recall-build";
import {
  readEmbeddingSettings,
  readRecallSettings,
  recallOptionsFromSettings,
} from "@/recall-settings";
import { maybeCreateRecallEmbeddingArms } from "@/reminders/recall-embedding-arms";
import { recallEntryHeader } from "@/reminders/recall-reminder";
import { runRecall } from "@/reminders/recall-service";
import type {
  RecallBuildCommand,
  RecallBuildResponseMessage,
  RecallNowCommand,
  RecallNowResponseMessage,
} from "@/types/recall-protocol";
import { getErrorMessage } from "@/utils/error";
import {
  isRecallBuildCommand,
  isRecallNowCommand,
} from "@/websocket/listener/recall-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * Passive-recall maintenance handlers (`recall_build`, `recall_now`).
 *
 * Both bodies are the same two calls the TUI's `/recall build` and
 * `/recall now` already make — `buildRecallCorpus` and `runRecall` — so the
 * protocol cannot drift from the command. What this module adds is only the
 * wire adaptation: the agent scope the TUI takes from the current conversation,
 * the structured summary instead of the preformatted lines, and the
 * `not_supported` answer for a backend without a local transcript store.
 *
 * `resolveBackend`, `build` and `run` are the test seams; production callers
 * omit them and get the process-wide backend and the real implementations.
 */
export type RecallProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

export interface RecallProtocolDeps {
  /** Backend accessor; production callers omit it. */
  resolveBackend?: () => Backend;
  /** Whole-store index build; production callers omit it. */
  build?: typeof buildRecallCorpus;
  /** Dry-run search; production callers omit it. */
  run?: typeof runRecall;
}

/**
 * What a non-local backend answers.
 *
 * Passive recall searches this machine's transcripts and memory files, so a
 * backend without a local store has nothing to index or search. The commands
 * still exist there (the family is additive), which is why the refusal is an
 * answer and not a dropped frame.
 */
export const RECALL_LOCAL_BACKEND_REQUIRED_TEXT =
  "not_supported: recall_build/recall_now require the local backend";

/** A whitespace-only query is refused before any store is touched. */
export const RECALL_INVALID_QUERY_TEXT =
  "invalid_argument: query must be a non-empty string";

type RecallSend = (payload: unknown) => boolean;

function createRecallSend(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): RecallSend {
  return (payload) =>
    safeSocketSend(
      socket,
      payload,
      "listener_recall_send_failed",
      "listener_recall_protocol",
    );
}

/** The local store a recall operation works on, or the refusal sentence. */
function resolveLocalStore(
  deps: RecallProtocolDeps,
): { backend: LocalBackend } | { error: string } {
  try {
    const backend = deps.resolveBackend?.() ?? getBackend();
    if (!(backend instanceof LocalBackend)) {
      return { error: RECALL_LOCAL_BACKEND_REQUIRED_TEXT };
    }
    return { backend };
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
}

/** `recall_build`: the whole-store re-index, scoped to one agent. */
export async function handleRecallBuildCommand(
  command: RecallBuildCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: RecallProtocolDeps = {},
): Promise<void> {
  const send = createRecallSend(socket, safeSocketSend);
  const store = resolveLocalStore(deps);
  if ("error" in store) {
    const response: RecallBuildResponseMessage = {
      type: "recall_build_response",
      request_id: command.request_id,
      success: false,
      summary: null,
      error: store.error,
    };
    send(response);
    return;
  }

  try {
    const result = await (deps.build ?? buildRecallCorpus)(
      store.backend.getLocalStorageDir(),
      {
        // The listener is interactive even though this task is detached: yielding
        // keeps turn handling and status frames responsive during a large build.
        yieldEvery: 8,
        agentId: command.runtime.agent_id,
        ...(command.timeout_ms === undefined
          ? {}
          : { timeoutMs: command.timeout_ms }),
      },
    );
    const response: RecallBuildResponseMessage = {
      type: "recall_build_response",
      request_id: command.request_id,
      success: true,
      summary: {
        conversations: result.conversations,
        indexed: result.indexed,
        records: result.records,
        skipped: result.skipped,
        failures: result.failures.map((failure) => ({ ...failure })),
        elapsedMs: result.elapsedMs,
        timedOut: result.timedOut,
      },
    };
    send(response);
  } catch (error) {
    const response: RecallBuildResponseMessage = {
      type: "recall_build_response",
      request_id: command.request_id,
      success: false,
      summary: null,
      error: getErrorMessage(error),
    };
    send(response);
  }
}

/** `recall_now`: the manual probe, and deliberately not the injection text. */
export async function handleRecallNowCommand(
  command: RecallNowCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: RecallProtocolDeps = {},
): Promise<void> {
  const send = createRecallSend(socket, safeSocketSend);
  const store = resolveLocalStore(deps);
  if ("error" in store) {
    const response: RecallNowResponseMessage = {
      type: "recall_now_response",
      request_id: command.request_id,
      success: false,
      status: null,
      passages: [],
      timedOut: false,
      error: store.error,
    };
    send(response);
    return;
  }

  const query = command.query.trim();
  if (query.length === 0) {
    const response: RecallNowResponseMessage = {
      type: "recall_now_response",
      request_id: command.request_id,
      success: false,
      status: null,
      passages: [],
      timedOut: false,
      error: RECALL_INVALID_QUERY_TEXT,
    };
    send(response);
    return;
  }

  try {
    const settings = readRecallSettings();
    const embeddingSettings = readEmbeddingSettings();
    // The probe shows what a real turn would see, so the vector arm is fused
    // exactly as the turn path does. The factory answers `null` when there is
    // no usable space, which keeps the probe lexical-only instead of failing.
    const embeddingArms =
      embeddingSettings.enabled === true
        ? maybeCreateRecallEmbeddingArms({
            backend: store.backend,
            agentId: command.runtime.agent_id,
            settings: embeddingSettings,
          })
        : null;
    const decision = await (deps.run ?? runRecall)({
      backend: store.backend,
      agentId: command.runtime.agent_id,
      conversationId: command.runtime.conversation_id,
      userText: query,
      // Unused under `dryRun`: neither the window read nor the write happens.
      currentTurn: 0,
      dryRun: true,
      options: {
        // One builder for a full option record, so a new tunable cannot be
        // honoured by the turn path and silently defaulted here.
        ...recallOptionsFromSettings(settings),
        // The window is what the probe exists to look past.
        dedupTurns: 0,
        ...(command.timeout_ms === undefined
          ? {}
          : { timeoutMs: command.timeout_ms }),
      },
      ...(embeddingArms === null
        ? {}
        : {
            vectorSource: embeddingArms.vectorSource,
            fusion: embeddingArms.fusion,
          }),
    });
    const response: RecallNowResponseMessage = {
      type: "recall_now_response",
      request_id: command.request_id,
      success: true,
      status: decision.status,
      passages: decision.entries.map((entry) => ({
        source: entry.source,
        header: recallEntryHeader(entry),
        text: entry.text,
      })),
      timedOut: decision.timedOut === true,
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    };
    send(response);
  } catch (error) {
    const response: RecallNowResponseMessage = {
      type: "recall_now_response",
      request_id: command.request_id,
      success: false,
      status: null,
      passages: [],
      timedOut: false,
      error: getErrorMessage(error),
    };
    send(response);
  }
}

/** Family entry: claim one of the two commands, or answer `false`. */
export function handleRecallProtocolCommand(
  parsed: unknown,
  context: RecallProtocolCommandContext,
  deps: RecallProtocolDeps = {},
): boolean {
  const { socket, safeSocketSend, runDetachedListenerTask } = context;

  if (isRecallBuildCommand(parsed)) {
    runDetachedListenerTask("recall_build", async () => {
      await handleRecallBuildCommand(parsed, socket, safeSocketSend, deps);
    });
    return true;
  }

  if (isRecallNowCommand(parsed)) {
    runDetachedListenerTask("recall_now", async () => {
      await handleRecallNowCommand(parsed, socket, safeSocketSend, deps);
    });
    return true;
  }

  return false;
}
