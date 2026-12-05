import type WebSocket from "ws";
import {
  getMemoryRemoteStatus,
  type MemoryRemotePushSummary,
  type MemoryRemoteStatus,
  normalizeMemoryRemoteUrl,
  pushMemoryRemote,
  redactMemoryRemoteUrl,
  setMemoryRemote,
  unsetMemoryRemote,
} from "@/agent/memory-repository-service";
import type {
  MemoryRemotePushCommand,
  MemoryRemotePushResponseMessage,
  MemoryRemotePushSummaryWire,
  MemoryRemoteSetCommand,
  MemoryRemoteSetResponseMessage,
  MemoryRemoteStatusCommand,
  MemoryRemoteStatusResponseMessage,
  MemoryRemoteUnsetCommand,
  MemoryRemoteUnsetResponseMessage,
} from "@/types/memory-remote-protocol";
import { getErrorMessage } from "@/utils/error";
import {
  isMemoryRemotePushCommand,
  isMemoryRemoteSetCommand,
  isMemoryRemoteStatusCommand,
  isMemoryRemoteUnsetCommand,
} from "@/websocket/listener/memory-remote-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * Memory-repository remote handlers (`memory_remote_set/unset/status/push`).
 *
 * Thin wire adapters over `agent/memory-repository-service`, which is also what
 * `/memory remote` calls. The only rules that live here are the ones about the
 * wire: the URL length/control-character limits (a settings write should not
 * accept a megabyte), the redaction of error text (a thrown git error can echo
 * an auth header), and the split between "the command ran" (`success`) and
 * "the push was rejected" (`push.ok`).
 *
 * `status`, `set`, `unset` and `push` are the test seams; production callers
 * omit them and get the real service.
 */
export type MemoryRemoteProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

export interface MemoryRemoteProtocolDeps {
  status?: typeof getMemoryRemoteStatus;
  set?: typeof setMemoryRemote;
  unset?: typeof unsetMemoryRemote;
  push?: typeof pushMemoryRemote;
}

/** A remote URL this command will not store. */
export const MEMORY_REMOTE_URL_REQUIRED_TEXT =
  "invalid_argument: a memory remote URL is required";
export const MEMORY_REMOTE_URL_TOO_LONG_TEXT =
  "invalid_argument: a memory remote URL must be 2048 characters or fewer";
export const MEMORY_REMOTE_URL_ONE_LINE_TEXT =
  "invalid_argument: a memory remote URL must be a single line";

const MAX_URL_CHARS = 2048;

type RemoteSend = (payload: unknown) => boolean;

function createRemoteSend(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): RemoteSend {
  return (payload) =>
    safeSocketSend(
      socket,
      payload,
      "listener_memory_remote_send_failed",
      "listener_memory_remote",
    );
}

/** The URL as the service expects it, or the refusal sentence. */
function validateUrl(raw: string): { url: string } | { error: string } {
  if (raw.length > MAX_URL_CHARS)
    return { error: MEMORY_REMOTE_URL_TOO_LONG_TEXT };
  if (/[\r\n]/.test(raw)) return { error: MEMORY_REMOTE_URL_ONE_LINE_TEXT };
  const url = normalizeMemoryRemoteUrl(raw);
  if (url.length === 0) return { error: MEMORY_REMOTE_URL_REQUIRED_TEXT };
  return { url };
}

function toPushWire(
  summary: MemoryRemotePushSummary,
): MemoryRemotePushSummaryWire {
  return {
    ok: summary.ok,
    branch: summary.branch,
    url: summary.url,
    output: summary.output,
  };
}

function safeErrorMessage(error: unknown): string {
  return redactMemoryRemoteUrl(getErrorMessage(error));
}

function statusResponse(
  command: MemoryRemoteStatusCommand,
  status: MemoryRemoteStatus,
): MemoryRemoteStatusResponseMessage {
  return {
    type: "memory_remote_status_response",
    request_id: command.request_id,
    agent_id: command.agent_id,
    success: true,
    configured: status.configured,
    url: status.url,
    push_log: status.pushLog,
    repo_present: status.repoPresent,
  };
}

/** `memory_remote_set`: store the URL, and nothing else. */
export async function handleMemoryRemoteSetCommand(
  command: MemoryRemoteSetCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: MemoryRemoteProtocolDeps = {},
): Promise<void> {
  const send = createRemoteSend(socket, safeSocketSend);
  const validated = validateUrl(command.url);
  if ("error" in validated) {
    const response: MemoryRemoteSetResponseMessage = {
      type: "memory_remote_set_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: false,
      url: null,
      error: validated.error,
    };
    send(response);
    return;
  }

  try {
    const result = await (deps.set ?? setMemoryRemote)(
      command.agent_id,
      validated.url,
    );
    const response: MemoryRemoteSetResponseMessage = {
      type: "memory_remote_set_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: true,
      url: result.url,
    };
    send(response);
  } catch (error) {
    const response: MemoryRemoteSetResponseMessage = {
      type: "memory_remote_set_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: false,
      url: null,
      error: safeErrorMessage(error),
    };
    send(response);
  }
}

/** `memory_remote_unset`: remove the URL; "nothing configured" is not an error. */
export async function handleMemoryRemoteUnsetCommand(
  command: MemoryRemoteUnsetCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: MemoryRemoteProtocolDeps = {},
): Promise<void> {
  const send = createRemoteSend(socket, safeSocketSend);
  try {
    const result = await (deps.unset ?? unsetMemoryRemote)(command.agent_id);
    const response: MemoryRemoteUnsetResponseMessage = {
      type: "memory_remote_unset_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: true,
      cleared: result.removed,
      previous_url: result.previousUrl,
    };
    send(response);
  } catch (error) {
    const response: MemoryRemoteUnsetResponseMessage = {
      type: "memory_remote_unset_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: false,
      cleared: false,
      previous_url: null,
      error: safeErrorMessage(error),
    };
    send(response);
  }
}

/** `memory_remote_status`: configured URL, push-log tail, repository presence. */
export async function handleMemoryRemoteStatusCommand(
  command: MemoryRemoteStatusCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: MemoryRemoteProtocolDeps = {},
): Promise<void> {
  const send = createRemoteSend(socket, safeSocketSend);
  try {
    const status = await (deps.status ?? getMemoryRemoteStatus)(
      command.agent_id,
    );
    send(statusResponse(command, status));
  } catch (error) {
    const response: MemoryRemoteStatusResponseMessage = {
      type: "memory_remote_status_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: false,
      configured: false,
      url: null,
      push_log: "",
      repo_present: false,
      error: safeErrorMessage(error),
    };
    send(response);
  }
}

/** `memory_remote_push`: one push attempt, summarised. */
export async function handleMemoryRemotePushCommand(
  command: MemoryRemotePushCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: MemoryRemoteProtocolDeps = {},
): Promise<void> {
  const send = createRemoteSend(socket, safeSocketSend);
  try {
    const summary = await (deps.push ?? pushMemoryRemote)(command.agent_id);
    const response: MemoryRemotePushResponseMessage = {
      type: "memory_remote_push_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: true,
      push: toPushWire(summary),
    };
    send(response);
  } catch (error) {
    const response: MemoryRemotePushResponseMessage = {
      type: "memory_remote_push_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: false,
      push: null,
      error: safeErrorMessage(error),
    };
    send(response);
  }
}

/** Family entry: claim one of the four commands, or answer `false`. */
export function handleMemoryRemoteProtocolCommand(
  parsed: unknown,
  context: MemoryRemoteProtocolCommandContext,
  deps: MemoryRemoteProtocolDeps = {},
): boolean {
  const { socket, safeSocketSend, runDetachedListenerTask } = context;

  if (isMemoryRemoteSetCommand(parsed)) {
    runDetachedListenerTask("memory_remote_set", async () => {
      await handleMemoryRemoteSetCommand(parsed, socket, safeSocketSend, deps);
    });
    return true;
  }

  if (isMemoryRemoteUnsetCommand(parsed)) {
    runDetachedListenerTask("memory_remote_unset", async () => {
      await handleMemoryRemoteUnsetCommand(
        parsed,
        socket,
        safeSocketSend,
        deps,
      );
    });
    return true;
  }

  if (isMemoryRemoteStatusCommand(parsed)) {
    runDetachedListenerTask("memory_remote_status", async () => {
      await handleMemoryRemoteStatusCommand(
        parsed,
        socket,
        safeSocketSend,
        deps,
      );
    });
    return true;
  }

  if (isMemoryRemotePushCommand(parsed)) {
    runDetachedListenerTask("memory_remote_push", async () => {
      await handleMemoryRemotePushCommand(parsed, socket, safeSocketSend, deps);
    });
    return true;
  }

  return false;
}
