import type WebSocket from "ws";
import {
  type DisableMemfsResult,
  disableMemfs,
  type MemfsMaintenanceDeps,
  type ResetMemfsFailure,
  resetMemfs,
  syncMemfs,
} from "@/agent/memfs-maintenance";
import type {
  DisableMemfsCommand,
  DisableMemfsResponseMessage,
  ResetMemfsCommand,
  ResetMemfsResponseMessage,
  SyncMemfsCommand,
  SyncMemfsResponseMessage,
} from "@/types/memfs-protocol";
import { getErrorMessage } from "@/utils/error";
import {
  isDisableMemfsCommand,
  isResetMemfsCommand,
  isSyncMemfsCommand,
} from "@/websocket/listener/memfs-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * MemFS maintenance handlers (`disable_memfs`, `sync_memfs`, `reset_memfs`).
 *
 * The bodies are the local repository operations the TUI's `/memory memfs`
 * commands use; this module only adapts them to the wire. The three operations
 * differ in what they are allowed to do to the repository, and the response
 * shapes say so:
 *
 * - disable reports what was kept and what now refuses to run;
 * - sync reports validation findings as data, not as errors;
 * - reset answers with both the repository and the backup path, on success and
 *   on failure, because a failed reset must never claim the old tree is gone.
 *
 * `disable`, `sync` and `reset` are the test seams; production callers omit
 * them and get the real services.
 */
export type MemfsProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

export interface MemfsProtocolDeps extends MemfsMaintenanceDeps {
  disable?: typeof disableMemfs;
  sync?: typeof syncMemfs;
  reset?: typeof resetMemfs;
  /** Push a "the memory view is stale" notification; injected so tests stay local. */
  emitMemoryUpdated?: (
    socket: WebSocket,
    safeSocketSend: SafeSocketSend,
  ) => void;
}

type MemfsSend = (payload: unknown) => boolean;

function createMemfsSend(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): MemfsSend {
  return (payload) =>
    safeSocketSend(
      socket,
      payload,
      "listener_memfs_maintenance_send_failed",
      "listener_memfs_maintenance",
    );
}

function defaultEmitMemoryUpdated(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): void {
  safeSocketSend(
    socket,
    {
      type: "memory_updated",
      affected_paths: ["*"],
      timestamp: Date.now(),
    },
    "listener_memfs_maintenance_send_failed",
    "listener_memfs_maintenance",
  );
}

function emitMemoryUpdated(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: MemfsProtocolDeps,
): void {
  (deps.emitMemoryUpdated ?? defaultEmitMemoryUpdated)(socket, safeSocketSend);
}

function disableResponse(
  command: DisableMemfsCommand,
  result: DisableMemfsResult,
): DisableMemfsResponseMessage {
  return {
    type: "disable_memfs_response",
    request_id: command.request_id,
    agent_id: command.agent_id,
    success: true,
    memory_directory: result.memoryDirectory,
    files_kept: result.filesKept,
    git_history_kept: result.gitHistoryKept,
    commits_kept: result.commitsKept,
    unavailable: result.unavailable.map((feature) => ({ ...feature })),
  };
}

/** `disable_memfs`: the setting off, the repository untouched. */
export async function handleDisableMemfsCommand(
  command: DisableMemfsCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: MemfsProtocolDeps = {},
): Promise<void> {
  const send = createMemfsSend(socket, safeSocketSend);
  try {
    const result = await (deps.disable ?? disableMemfs)(command.agent_id);
    send(disableResponse(command, result));
    emitMemoryUpdated(socket, safeSocketSend, deps);
  } catch (error) {
    const response: DisableMemfsResponseMessage = {
      type: "disable_memfs_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: false,
      memory_directory: null,
      files_kept: 0,
      git_history_kept: false,
      commits_kept: null,
      unavailable: [],
      error: getErrorMessage(error),
    };
    send(response);
  }
}

/** `sync_memfs`: validate the local repository, creating it when absent. */
export async function handleSyncMemfsCommand(
  command: SyncMemfsCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: MemfsProtocolDeps = {},
): Promise<void> {
  const send = createMemfsSend(socket, safeSocketSend);
  try {
    const result = await (deps.sync ?? syncMemfs)(command.agent_id, {
      ...(deps.initializeRepo === undefined
        ? {}
        : { initializeRepo: deps.initializeRepo }),
    });
    const response: SyncMemfsResponseMessage = {
      type: "sync_memfs_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: true,
      memory_directory: result.memoryDirectory,
      repo_present: result.repoPresent,
      initialized: result.initialized,
      head: result.head,
      branch: result.branch,
      dirty_files: result.dirtyFiles,
      commits: result.commits,
      problems: [...result.problems],
    };
    send(response);
    if (result.initialized) {
      emitMemoryUpdated(socket, safeSocketSend, deps);
    }
  } catch (error) {
    const response: SyncMemfsResponseMessage = {
      type: "sync_memfs_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: false,
      memory_directory: null,
      repo_present: false,
      initialized: false,
      head: null,
      branch: null,
      dirty_files: 0,
      commits: 0,
      problems: [],
      error: getErrorMessage(error),
    };
    send(response);
  }
}

/** `reset_memfs`: verified backup, then a fresh repository. */
export async function handleResetMemfsCommand(
  command: ResetMemfsCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: MemfsProtocolDeps = {},
): Promise<void> {
  const send = createMemfsSend(socket, safeSocketSend);
  try {
    const result = await (deps.reset ?? resetMemfs)(command.agent_id, {
      ...(deps.initializeRepo === undefined
        ? {}
        : { initializeRepo: deps.initializeRepo }),
    });
    if ("error" in result) {
      const failure: ResetMemfsFailure = result;
      const response: ResetMemfsResponseMessage = {
        type: "reset_memfs_response",
        request_id: command.request_id,
        agent_id: command.agent_id,
        success: false,
        memory_directory: failure.memoryDirectory,
        backup_path: failure.backupPath,
        backed_up: failure.backupPath !== null,
        files_removed: 0,
        initialized: false,
        error: failure.error,
      };
      send(response);
      return;
    }
    const response: ResetMemfsResponseMessage = {
      type: "reset_memfs_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: true,
      memory_directory: result.memoryDirectory,
      backup_path: result.backupPath,
      backed_up: result.backedUp,
      files_removed: result.filesRemoved,
      initialized: result.initialized,
    };
    send(response);
    emitMemoryUpdated(socket, safeSocketSend, deps);
  } catch (error) {
    const response: ResetMemfsResponseMessage = {
      type: "reset_memfs_response",
      request_id: command.request_id,
      agent_id: command.agent_id,
      success: false,
      memory_directory: null,
      backup_path: null,
      backed_up: false,
      files_removed: 0,
      initialized: false,
      error: getErrorMessage(error),
    };
    send(response);
  }
}

/** Family entry: claim one of the three commands, or answer `false`. */
export function handleMemfsProtocolCommand(
  parsed: unknown,
  context: MemfsProtocolCommandContext,
  deps: MemfsProtocolDeps = {},
): boolean {
  const { socket, safeSocketSend, runDetachedListenerTask } = context;

  if (isDisableMemfsCommand(parsed)) {
    runDetachedListenerTask("disable_memfs", async () => {
      await handleDisableMemfsCommand(parsed, socket, safeSocketSend, deps);
    });
    return true;
  }

  if (isSyncMemfsCommand(parsed)) {
    runDetachedListenerTask("sync_memfs", async () => {
      await handleSyncMemfsCommand(parsed, socket, safeSocketSend, deps);
    });
    return true;
  }

  if (isResetMemfsCommand(parsed)) {
    runDetachedListenerTask("reset_memfs", async () => {
      await handleResetMemfsCommand(parsed, socket, safeSocketSend, deps);
    });
    return true;
  }

  return false;
}
