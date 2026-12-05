import { describe, expect, test } from "bun:test";
import type WebSocket from "ws";
import type {
  MemoryRemotePushSummary,
  MemoryRemoteSetResult,
  MemoryRemoteStatus,
  MemoryRemoteUnsetResult,
} from "@/agent/memory-repository-service";
import type {
  MemoryRemotePushResponseMessage,
  MemoryRemoteSetResponseMessage,
  MemoryRemoteStatusResponseMessage,
  MemoryRemoteUnsetResponseMessage,
} from "@/types/memory-remote-protocol";
import { parseServerMessage } from "@/websocket/listener/protocol-inbound";
import {
  handleMemoryRemoteProtocolCommand,
  handleMemoryRemotePushCommand,
  handleMemoryRemoteSetCommand,
  handleMemoryRemoteStatusCommand,
  handleMemoryRemoteUnsetCommand,
  MEMORY_REMOTE_URL_ONE_LINE_TEXT,
  MEMORY_REMOTE_URL_REQUIRED_TEXT,
  MEMORY_REMOTE_URL_TOO_LONG_TEXT,
} from "./memory-remote";
import type { SafeSocketSend } from "./types";

/**
 * The four memory-repository remote wires.
 *
 * The repository semantics are covered in `agent/memory-repository-service.test`;
 * this file pins the wire adaptation: the guards, the family claim, the
 * snake_case mapping, the URL refusal sentences, the redaction of a thrown git
 * error, and the `success` vs `push.ok` split.
 */

const AGENT = "agent-memory-remote-wire";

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

const commandBase = { request_id: "req", agent_id: AGENT };

function pushSummary(): MemoryRemotePushSummary {
  return {
    ok: false,
    branch: null,
    url: "https://user:***@host/memory.git",
    output: "fatal: authentication failed",
  };
}

const COMMAND_TYPES = [
  "memory_remote_set",
  "memory_remote_unset",
  "memory_remote_status",
  "memory_remote_push",
] as const;

describe("memory remote wire parsing", () => {
  test("the four commands parse as themselves", () => {
    for (const type of COMMAND_TYPES) {
      expect(
        parseServerMessage(
          Buffer.from(
            JSON.stringify({
              type,
              ...commandBase,
              ...(type === "memory_remote_set"
                ? { url: "https://host/repo.git" }
                : {}),
            }),
          ),
        )?.type,
      ).toBe(type);
    }
  });

  test("set without a url string is not a command", () => {
    expect(
      parseServerMessage(
        Buffer.from(
          JSON.stringify({ type: "memory_remote_set", ...commandBase }),
        ),
      ),
    ).toBeNull();
  });

  test("an empty agent id is not a command", () => {
    for (const type of COMMAND_TYPES) {
      expect(
        parseServerMessage(
          Buffer.from(
            JSON.stringify({
              type,
              request_id: "req",
              agent_id: "  ",
              url: "https://host/repo.git",
            }),
          ),
        ),
      ).toBeNull();
    }
  });
});

describe("memory remote family dispatch", () => {
  test("claims the four commands and nothing else", () => {
    const claimed: string[] = [];
    const { socket, send } = harness();
    const context = {
      socket,
      safeSocketSend: send,
      runDetachedListenerTask: (name: string, _task: () => Promise<void>) => {
        claimed.push(name);
      },
    };
    for (const type of COMMAND_TYPES) {
      expect(
        handleMemoryRemoteProtocolCommand(
          {
            type,
            ...commandBase,
            url: "https://host/repo.git",
          },
          context,
        ),
      ).toBe(true);
    }
    expect(
      handleMemoryRemoteProtocolCommand(
        { type: "enable_memfs", ...commandBase },
        context,
      ),
    ).toBe(false);
    expect(claimed).toEqual([...COMMAND_TYPES]);
  });
});

describe("memory_remote_set", () => {
  test("stores the URL and returns the redacted copy", async () => {
    const stored: MemoryRemoteSetResult = {
      agentId: AGENT,
      url: "https://user:***@host/memory.git",
      initialPush: null,
    };
    const calls: string[] = [];
    const { sent, socket, send } = harness();
    await handleMemoryRemoteSetCommand(
      {
        type: "memory_remote_set",
        request_id: "req",
        agent_id: AGENT,
        url: "  https://user:secret@host/memory.git/  ",
      },
      socket,
      send,
      {
        set: async (agentId, url) => {
          calls.push(`${agentId} ${url}`);
          return stored;
        },
      },
    );
    // The handler normalizes before the service sees the value: no trailing
    // slash, no surrounding whitespace.
    expect(calls).toEqual([`${AGENT} https://user:secret@host/memory.git`]);
    const response = lastSent<MemoryRemoteSetResponseMessage>(sent);
    expect(response).toMatchObject({
      type: "memory_remote_set_response",
      agent_id: AGENT,
      success: true,
      url: "https://user:***@host/memory.git",
    });
    expect(JSON.stringify(response)).not.toContain("secret");
  });

  test("refuses an empty, over-long or multi-line URL before the service runs", async () => {
    for (const [url, error] of [
      ["   ", MEMORY_REMOTE_URL_REQUIRED_TEXT],
      [`https://host/${"a".repeat(2100)}`, MEMORY_REMOTE_URL_TOO_LONG_TEXT],
      ["https://host/repo.git\nrm -rf", MEMORY_REMOTE_URL_ONE_LINE_TEXT],
    ] as const) {
      const { sent, socket, send } = harness();
      await handleMemoryRemoteSetCommand(
        { type: "memory_remote_set", request_id: "req", agent_id: AGENT, url },
        socket,
        send,
        {
          set: async () => {
            throw new Error("the service must not run");
          },
        },
      );
      const response = lastSent<MemoryRemoteSetResponseMessage>(sent);
      expect(response.success).toBe(false);
      expect(response.url).toBeNull();
      expect(response.error).toBe(error);
    }
  });

  test("a thrown git error is redacted before it reaches the wire", async () => {
    const { sent, socket, send } = harness();
    await handleMemoryRemoteSetCommand(
      {
        type: "memory_remote_set",
        request_id: "req",
        agent_id: AGENT,
        url: "https://host/repo.git",
      },
      socket,
      send,
      {
        set: async () => {
          throw new Error(
            "git config failed for https://user:secret@host/repo.git",
          );
        },
      },
    );
    const response = lastSent<MemoryRemoteSetResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.error).toContain("https://user:***@host/repo.git");
    expect(response.error).not.toContain("secret");
  });
});

describe("memory_remote_unset", () => {
  test("reports what was removed", async () => {
    const removed: MemoryRemoteUnsetResult = {
      agentId: AGENT,
      removed: true,
      previousUrl: "https://host/repo.git",
    };
    const { sent, socket, send } = harness();
    await handleMemoryRemoteUnsetCommand(
      { type: "memory_remote_unset", ...commandBase },
      socket,
      send,
      { unset: async () => removed },
    );
    const response = lastSent<MemoryRemoteUnsetResponseMessage>(sent);
    expect(response).toMatchObject({
      success: true,
      cleared: true,
      previous_url: "https://host/repo.git",
    });
  });

  test("nothing configured is a successful no-op", async () => {
    const { sent, socket, send } = harness();
    await handleMemoryRemoteUnsetCommand(
      { type: "memory_remote_unset", ...commandBase },
      socket,
      send,
      {
        unset: async () => ({
          agentId: AGENT,
          removed: false,
          previousUrl: null,
        }),
      },
    );
    const response = lastSent<MemoryRemoteUnsetResponseMessage>(sent);
    expect(response.success).toBe(true);
    expect(response.cleared).toBe(false);
    expect(response.previous_url).toBeNull();
  });
});

describe("memory_remote_status", () => {
  test("maps the status report, including the push-log tail", async () => {
    const status: MemoryRemoteStatus = {
      agentId: AGENT,
      configured: true,
      url: "https://user:***@host/repo.git",
      pushLog: "--- abc on main ---\nexit=0",
      repoPresent: true,
    };
    const { sent, socket, send } = harness();
    await handleMemoryRemoteStatusCommand(
      { type: "memory_remote_status", ...commandBase },
      socket,
      send,
      { status: async () => status },
    );
    const response = lastSent<MemoryRemoteStatusResponseMessage>(sent);
    expect(response).toMatchObject({
      success: true,
      configured: true,
      url: "https://user:***@host/repo.git",
      push_log: "--- abc on main ---\nexit=0",
      repo_present: true,
    });
  });

  test("a thrown read is a failed response, never invented state", async () => {
    const { sent, socket, send } = harness();
    await handleMemoryRemoteStatusCommand(
      { type: "memory_remote_status", ...commandBase },
      socket,
      send,
      {
        status: async () => {
          throw new Error("git config unreadable");
        },
      },
    );
    const response = lastSent<MemoryRemoteStatusResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.configured).toBe(false);
    expect(response.url).toBeNull();
    expect(response.error).toBe("git config unreadable");
  });
});

describe("memory_remote_push", () => {
  test("a rejected push is a successful command carrying push.ok: false", async () => {
    const { sent, socket, send } = harness();
    await handleMemoryRemotePushCommand(
      { type: "memory_remote_push", ...commandBase },
      socket,
      send,
      { push: async () => pushSummary() },
    );
    const response = lastSent<MemoryRemotePushResponseMessage>(sent);
    expect(response.success).toBe(true);
    expect(response.push).toEqual({
      ok: false,
      branch: null,
      url: "https://user:***@host/memory.git",
      output: "fatal: authentication failed",
    });
  });

  test("a thrown push is a failed command with no summary", async () => {
    const { sent, socket, send } = harness();
    await handleMemoryRemotePushCommand(
      { type: "memory_remote_push", ...commandBase },
      socket,
      send,
      {
        push: async () => {
          throw new Error("spawn git ENOENT");
        },
      },
    );
    const response = lastSent<MemoryRemotePushResponseMessage>(sent);
    expect(response.success).toBe(false);
    expect(response.push).toBeNull();
    expect(response.error).toBe("spawn git ENOENT");
  });
});
