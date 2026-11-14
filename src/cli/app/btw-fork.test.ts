import { describe, expect, test } from "bun:test";
import type { Backend } from "@/backend";
import { forkConversationForBtw } from "@/cli/app/btw-fork";

type ForkOptions = Parameters<Backend["forkConversation"]>[1];

interface RecordedFork {
  conversationId: string;
  options?: ForkOptions;
}

function recordingBackend(): {
  backend: Pick<Backend, "forkConversation">;
  calls: RecordedFork[];
} {
  const calls: RecordedFork[] = [];
  const backend = {
    forkConversation: async (conversationId: string, options?: ForkOptions) => {
      calls.push({ conversationId, options });
      return { id: "conv-btw-fork" };
    },
  } as unknown as Pick<Backend, "forkConversation">;
  return { backend, calls };
}

describe("forkConversationForBtw", () => {
  test("forks a named conversation with the current context only", async () => {
    const { backend, calls } = recordingBackend();

    const forked = await forkConversationForBtw(backend, "conv-main");

    expect(forked.id).toBe("conv-btw-fork");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.conversationId).toBe("conv-main");
    expect(calls[0]?.options?.contextMode).toBe("inherited-context");
    expect(calls[0]?.options).not.toHaveProperty("agentId");
  });

  test("names the agent for an agent-scoped default conversation", async () => {
    const { backend, calls } = recordingBackend();

    await forkConversationForBtw(backend, "default", { agentId: "agent-main" });

    expect(calls[0]?.options?.agentId).toBe("agent-main");
    expect(calls[0]?.options?.contextMode).toBe("inherited-context");
  });

  test("never asks the backend for the full history", async () => {
    const { backend, calls } = recordingBackend();

    await forkConversationForBtw(backend, "conv-main", { agentId: "ignored" });

    expect(calls[0]?.options?.contextMode).not.toBe("inherited-history");
  });
});

describe("/btw handler wiring", () => {
  test("the handler forks through the context-only helper", async () => {
    const source = await Bun.file(
      new URL("./use-conversation-switching.ts", import.meta.url),
    ).text();

    expect(source).toContain('from "./btw-fork"');
    expect(source).toContain("forkConversationForBtw(");
    // The handler must not fall back to the backend default, which is the full
    // history this helper replaces.
    expect(source).not.toContain("backend.forkConversation(");
  });
});
