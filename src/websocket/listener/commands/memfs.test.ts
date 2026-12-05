import { describe, expect, test } from "bun:test";
import type WebSocket from "ws";
import type {
  DisableMemfsResult,
  MemfsDependentFeature,
  ResetMemfsFailure,
  ResetMemfsResult,
  SyncMemfsResult,
} from "@/agent/memfs-maintenance";
import type {
  DisableMemfsResponseMessage,
  ResetMemfsResponseMessage,
  SyncMemfsResponseMessage,
} from "@/types/memfs-protocol";
import { parseServerMessage } from "@/websocket/listener/protocol-inbound";
import {
  handleDisableMemfsCommand,
  handleMemfsProtocolCommand,
  handleResetMemfsCommand,
  handleSyncMemfsCommand,
} from "./memfs";
import type { SafeSocketSend } from "./types";

/**
 * The three MemFS maintenance wires.
 *
 * The enforcement — that disable keeps files, that sync validates, that reset
 * archives before replacing — is tested against real git repositories in
 * `agent/memfs-maintenance.test.ts`. This file pins the wire adaptation: the
 * guards, the family claim, the snake_case mapping, the `memory_updated`
 * notification, and the failure shapes (in particular that a failed reset
 * still carries the repository and backup locations).
 */

const AGENT = "agent-memfs-wire";

type Sent = Array<Record<string, unknown>>;

function harness(): { sent: Sent; socket: WebSocket; send: SafeSocketSend } {
  const sent: Sent = [];
  const socket = {} as WebSocket;
  const send: SafeSocketSend = (_socket, payload) => {
    sent.push(payload as Record<string, unknown>);
    return true;
  };
  return { sent, socket, send };
}

function lastSent<T = Record<string, unknown>>(sent: Sent): T {
  const payload = sent.at(-1);
  if (payload === undefined) throw new Error("nothing was sent");
  return payload as T;
}

function disableResult(): DisableMemfsResult {
  const unavailable: MemfsDependentFeature[] = [
    { feature: "reflection", reason: "reflection needs the repository" },
    { feature: "memory_sync", reason: "sync is skipped" },
  ];
  return {
    memoryDirectory: "/tmp/memory",
    filesKept: 3,
    gitHistoryKept: true,
    commitsKept: 7,
    unavailable,
  };
}

function syncResult(): SyncMemfsResult {
  return {
    memoryDirectory: "/tmp/memory",
    repoPresent: true,
    initialized: false,
    head: "a".repeat(40),
    branch: "main",
    dirtyFiles: 2,
    commits: 5,
    problems: ["a problem"],
  };
}

function resetResult(): ResetMemfsResult {
  return {
    memoryDirectory: "/tmp/memory",
    backupPath: "/tmp/memory-reset-backups/stamp",
    backedUp: true,
    filesRemoved: 4,
    initialized: true,
  };
}

describe("memfs maintenance wire parsing", () => {
  const COMMAND_TYPES = ["disable_memfs", "sync_memfs", "reset_memfs"] as const;

  test("the three commands parse as themselves", () => {
    for (const type of COMMAND_TYPES) {
      expect(
        parseServerMessage(
          Buffer.from(
            JSON.stringify({
              type,
              request_id: "req",
              agent_id: AGENT,
            }),
          ),
        )?.type,
      ).toBe(type);
    }
  });

  test("an empty agent id is not a command", () => {
    for (const type of COMMAND_TYPES) {
      expect(
        parseServerMessage(
          Buffer.from(
            JSON.stringify({ type, request_id: "req", agent_id: "   " }),
          ),
        ),
      ).toBeNull();
    }
  });

  test("a missing request id is not a command", () => {
    expect(
      parseServerMessage(
        Buffer.from(JSON.stringify({ type: "sync_memfs", agent_id: AGENT })),
      ),
    ).toBeNull();
  });
});

describe("memfs maintenance family dispatch", () => {
  test("claims the three commands and not the older memfs command", () => {
    const claimed: string[] = [];
    const { socket, send } = harness();
    const context = {
      socket,
      safeSocketSend: send,
      runDetachedListenerTask: (name: string, _task: () => Promise<void>) => {
        claimed.push(name);
      },
    };
    for (const type of ["disable_memfs", "sync_memfs", "reset_memfs"]) {
      expect(
        handleMemfsProtocolCommand(
          { type, request_id: "req", agent_id: AGENT },
          context,
        ),
      ).toBe(true);
    }
    expect(
      handleMemfsProtocolCommand(
        { type: "enable_memfs", request_id: "req", agent_id: AGENT },
        context,
      ),
    ).toBe(false);
    expect(claimed).toEqual(["disable_memfs", "sync_memfs", "reset_memfs"]);
  });
});

describe("disable_memfs", () => {
  test("maps the kept-state result and asks the client to refresh memory", async () => {
    const { sent, socket, send } = harness();
    const notifications: string[] = [];
    await handleDisableMemfsCommand(
      { type: "disable_memfs", request_id: "req", agent_id: AGENT },
      socket,
      send,
      {
        disable: async () => disableResult(),
        emitMemoryUpdated: () => notifications.push("memory_updated"),
      },
    );
    const response = lastSent<DisableMemfsResponseMessage>(sent);
    expect(response).toMatchObject({
      type: "disable_memfs_response",
      request_id: "req",
      agent_id: AGENT,
      success: true,
      memory_directory: "/tmp/memory",
      files_kept: 3,
      git_history_kept: true,
      commits_kept: 7,
    });
    expect(response.unavailable).toHaveLength(2);
    expect(notifications).toEqual(["memory_updated"]);
  });

  test("a thrown disable is a failed response with no kept-state claims", async () => {
    const { sent, socket, send } = harness();
    await handleDisableMemfsCommand(
      { type: "disable_memfs", request_id: "req", agent_id: AGENT },
      socket,
      send,
      {
        disable: async () => {
          throw new Error("settings are not loaded");
        },
      },
    );
    const response = lastSent<DisableMemfsResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.memory_directory).toBeNull();
    expect(response.files_kept).toBe(0);
    expect(response.git_history_kept).toBe(false);
    expect(response.commits_kept).toBeNull();
    expect(response.unavailable).toEqual([]);
    expect(response.error).toBe("settings are not loaded");
  });
});

describe("sync_memfs", () => {
  test("returns the validation report and does not re-notify for an existing repo", async () => {
    const { sent, socket, send } = harness();
    const notifications: string[] = [];
    await handleSyncMemfsCommand(
      { type: "sync_memfs", request_id: "req", agent_id: AGENT },
      socket,
      send,
      {
        sync: async () => syncResult(),
        emitMemoryUpdated: () => notifications.push("memory_updated"),
      },
    );
    const response = lastSent<SyncMemfsResponseMessage>(sent);
    expect(response).toMatchObject({
      type: "sync_memfs_response",
      success: true,
      memory_directory: "/tmp/memory",
      repo_present: true,
      initialized: false,
      head: "a".repeat(40),
      branch: "main",
      dirty_files: 2,
      commits: 5,
      problems: ["a problem"],
    });
    expect(notifications).toEqual([]);
  });

  test("a repository created by the sync prompts a memory refresh", async () => {
    const { socket, send } = harness();
    const notifications: string[] = [];
    await handleSyncMemfsCommand(
      { type: "sync_memfs", request_id: "req", agent_id: AGENT },
      socket,
      send,
      {
        sync: async () => ({ ...syncResult(), initialized: true }),
        emitMemoryUpdated: () => notifications.push("memory_updated"),
      },
    );
    expect(notifications).toEqual(["memory_updated"]);
  });

  test("a thrown sync is a failed response", async () => {
    const { sent, socket, send } = harness();
    await handleSyncMemfsCommand(
      { type: "sync_memfs", request_id: "req", agent_id: AGENT },
      socket,
      send,
      {
        sync: async () => {
          throw new Error("git is not installed");
        },
      },
    );
    const response = lastSent<SyncMemfsResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.repo_present).toBe(false);
    expect(response.error).toBe("git is not installed");
  });
});

describe("reset_memfs", () => {
  test("returns the fresh repository and the backup path", async () => {
    const { sent, socket, send } = harness();
    const notifications: string[] = [];
    await handleResetMemfsCommand(
      { type: "reset_memfs", request_id: "req", agent_id: AGENT },
      socket,
      send,
      {
        reset: async () => resetResult(),
        emitMemoryUpdated: () => notifications.push("memory_updated"),
      },
    );
    const response = lastSent<ResetMemfsResponseMessage>(sent);
    expect(response).toMatchObject({
      type: "reset_memfs_response",
      success: true,
      memory_directory: "/tmp/memory",
      backup_path: "/tmp/memory-reset-backups/stamp",
      backed_up: true,
      files_removed: 4,
      initialized: true,
    });
    expect(notifications).toEqual(["memory_updated"]);
  });

  test("a failed reset still reports the repository and the actual backup location", async () => {
    const failure: ResetMemfsFailure = {
      memoryDirectory: "/tmp/memory",
      backupPath: "/tmp/memory-reset-backups/stamp",
      error: "fresh repository could not be created",
    };
    const { sent, socket, send } = harness();
    await handleResetMemfsCommand(
      { type: "reset_memfs", request_id: "req", agent_id: AGENT },
      socket,
      send,
      { reset: async () => failure },
    );
    const response = lastSent<ResetMemfsResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.memory_directory).toBe("/tmp/memory");
    expect(response.backup_path).toBe("/tmp/memory-reset-backups/stamp");
    expect(response.backed_up).toBe(true);
    expect(response.error).toBe("fresh repository could not be created");
  });

  test("a thrown reset carries no path claims", async () => {
    const { sent, socket, send } = harness();
    await handleResetMemfsCommand(
      { type: "reset_memfs", request_id: "req", agent_id: AGENT },
      socket,
      send,
      {
        reset: async () => {
          throw new Error("unexpected");
        },
      },
    );
    const response = lastSent<ResetMemfsResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.memory_directory).toBeNull();
    expect(response.backup_path).toBeNull();
    expect(response.backed_up).toBe(false);
    expect(response.error).toBe("unexpected");
  });
});
