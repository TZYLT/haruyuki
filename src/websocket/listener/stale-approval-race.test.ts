import { describe, expect, test } from "bun:test";
import { __testSetBackend } from "@/backend";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { resolveStaleApprovals } from "./send";
import type { ListenerTransport } from "./transport";

// Stale approval recovery may race another client that resolves the same calls
// between our first read and our denial. Re-reading the server before denying
// must keep the calls another client already answered out of the denial payload,
// and a failed re-read must surface as a failure rather than as "resolved".

function createTransport(): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: () => {},
  };
}

function createPreparedToolContext() {
  return {
    toolset: "codex",
    toolsetPreference: "auto",
    preparedToolContext: {
      contextId: "context-1",
      loadedToolNames: [],
      clientTools: [],
      clientSkills: [],
    },
  } as never;
}

const call = (id: string) => ({
  toolCallId: id,
  toolName: "Bash",
  toolArgs: '{"command":"pwd"}',
});

type Snapshot = Array<ReturnType<typeof call>>;
type Read = Snapshot | Error;

function recover(
  reads: Read[],
  send: () => Promise<{ kind: "stream"; stream: never }> = async () => ({
    kind: "stream" as const,
    stream: {} as never,
  }),
  drains: unknown[] = [],
) {
  const runtime = getOrCreateScopedRuntime(
    createRuntime(),
    "agent-1",
    "conv-1",
  );
  const turnLease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
    initialStatus: "WAITING_FOR_API_RESPONSE",
  });
  const sent: string[] = [];
  let readsDone = 0;
  const promise = resolveStaleApprovals(runtime, createTransport(), turnLease, {
    retrieveAgent: async () => ({ id: "agent-1" }) as never,
    getResumeData: async () => {
      const read = reads[Math.min(readsDone, reads.length - 1)];
      readsDone += 1;
      if (read instanceof Error) throw read;
      return {
        pendingApproval: read?.[0] ?? null,
        pendingApprovals: read ?? [],
        messageHistory: [],
      };
    },
    prepareToolExecutionContext: async () => createPreparedToolContext(),
    sendApprovalContinuation: async (_conversationId, messages) => {
      sent.push(JSON.stringify(messages));
      return send();
    },
    drainRecoveryStream: async () =>
      (drains.shift() ?? {
        stopReason: "end_turn",
        apiDurationMs: 0,
      }) as never,
  });
  return { promise, sent, readsSoFar: () => readsDone };
}

describe("stale approval recovery races another client", () => {
  test("denies only the calls that are still pending", async () => {
    const { promise, sent, readsSoFar } = recover([
      [call("call-a"), call("call-b")],
      [call("call-b")],
    ]);

    await expect(promise).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(readsSoFar()).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("call-b");
    expect(sent[0]).not.toContain("call-a");
  });

  test("sends no denial when the server reports nothing pending", async () => {
    const { promise, sent } = recover([[call("call-a")], []]);

    await expect(promise).resolves.toBeNull();
    expect(sent).toEqual([]);
  });

  test("a failed re-read throws instead of being treated as resolved", async () => {
    const { promise, sent } = recover([
      [call("call-a")],
      new Error("resume read failed"),
    ]);

    await expect(promise).rejects.toThrow("resume read failed");
    expect(sent).toEqual([]);
  });

  test("a backend-not-found re-read ends recovery without denying", async () => {
    const notFound = Object.assign(new Error("conversation not found"), {
      name: "LocalBackendNotFoundError",
    });
    const { promise, sent } = recover([[call("call-a")], notFound]);

    await expect(promise).resolves.toBeNull();
    expect(sent).toEqual([]);
  });

  test("a rejection for a call another client resolved mid-send is not an error", async () => {
    const { promise, sent } = recover(
      [[call("call-a")], [call("call-a")], []],
      async () => {
        throw new Error("Approval continuation conflict");
      },
    );

    await expect(promise).resolves.toBeNull();
    expect(sent).toHaveLength(1);
  });

  test("a rejection still surfaces when the call is still pending", async () => {
    const { promise } = recover(
      [[call("call-a")], [call("call-a")]],
      async () => {
        throw new Error("Approval continuation conflict");
      },
    );

    await expect(promise).rejects.toThrow("Approval continuation conflict");
  });

  test("a failed re-read during send recovery cannot end recovery quietly", async () => {
    const { promise } = recover(
      [[call("call-a")], [call("call-a")], new Error("resume read failed")],
      async () => {
        throw new Error("Approval continuation conflict");
      },
    );

    await expect(promise).rejects.toThrow("Approval continuation conflict");
  });

  test("a second round with a fresh pending call gets its own batch", async () => {
    const { promise, sent } = recover(
      [[call("call-t1")], [call("call-t1")]],
      async () => ({ kind: "stream" as const, stream: {} as never }),
      [
        {
          stopReason: "requires_approval",
          approvals: [call("call-t2")],
          apiDurationMs: 0,
        },
        { stopReason: "end_turn", apiDurationMs: 0 },
      ],
    );

    await expect(promise).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("call-t1");
    expect(sent[1]).toContain("call-t2");
    expect(sent[1]).not.toContain("call-t1");
  });

  test("a real failed resume read rejects instead of ending recovery", async () => {
    __testSetBackend({
      retrieveConversation: async () => {
        throw new Error("resume read failed");
      },
      getConversationResumeTail: async () => {
        throw new Error("resume read failed");
      },
    } as never);
    try {
      const runtime = getOrCreateScopedRuntime(
        createRuntime(),
        "agent-1",
        "conv-read-error",
      );
      const turnLease = runtime.turnLifecycle.begin({
        origin: "message",
        workingDirectory: process.cwd(),
        initialStatus: "WAITING_FOR_API_RESPONSE",
      });

      // No injected read: the real `getResumeDataFromBackend` is used, so this
      // pins the end-to-end rule that a failed read is not "nothing pending".
      const promise = resolveStaleApprovals(
        runtime,
        createTransport(),
        turnLease,
        {
          retrieveAgent: async () => ({ id: "agent-1" }) as never,
          prepareToolExecutionContext: async () => createPreparedToolContext(),
        },
      );

      await expect(promise).rejects.toThrow("resume read failed");
    } finally {
      __testSetBackend(null);
    }
  });
});
