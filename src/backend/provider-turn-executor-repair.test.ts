import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type { HeadlessTurnExecutorInput } from "@/backend/dev/headless-turn-executor";
import {
  type ProviderStreamAdapter,
  ProviderTurnExecutor,
  providerLocalMessage,
  providerStreamPart,
} from "@/backend/dev/provider-turn-executor";
import {
  emptyLocalUsage,
  type LocalAssistantMessage,
} from "@/backend/local/local-message";
import { LocalStore } from "@/backend/local/local-store";
import {
  isLocalStreamChunkOnly,
  type ProviderStreamPart,
} from "@/backend/local/local-stream-chunks";

function part(value: Record<string, unknown>): ProviderStreamPart {
  return value as unknown as ProviderStreamPart;
}

function input(): HeadlessTurnExecutorInput {
  return {
    conversationId: "local-conv-1",
    agentId: "agent-local-1",
    agent: {
      id: "agent-local-1",
      name: "Local",
      description: null,
      system: "",
      tags: [],
      model: "openai/gpt-5.5",
      model_settings: {},
    },
    body: { messages: [] } as never,
    history: [],
    uiMessages: [],
  };
}

async function collect(
  stream: AsyncIterable<LettaStreamingResponse>,
): Promise<LettaStreamingResponse[]> {
  const chunks: LettaStreamingResponse[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function assistantMessage(): LocalAssistantMessage {
  return {
    id: "local-assistant-final",
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.5",
    usage: emptyLocalUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

describe("provider stream repair of unstreamed content", () => {
  test("streams a block the provider reported only in its final message", async () => {
    // Seen in the field on tool-use steps: the provider emitted the tool call
    // on the stream but kept the leading text in the final message, so the text
    // was in the store and never on the wire. The consumer then drew the text
    // only when the turn ended.
    const text = "先休眠，中途出消息，再读目录。";
    const message: LocalAssistantMessage = {
      ...assistantMessage(),
      content: [
        { type: "text", text },
        {
          type: "toolCall",
          id: "call-1",
          name: "Bash",
          arguments: { command: "sleep 3" },
        },
      ],
      stopReason: "toolUse",
    };
    const adapter: ProviderStreamAdapter = {
      async *stream() {
        yield providerStreamPart(
          part({
            type: "toolcall_end",
            contentIndex: 1,
            toolCall: {
              type: "toolCall",
              id: "call-1",
              name: "Bash",
              arguments: { command: "sleep 3" },
            },
            partial: message,
          }),
        );
        yield providerLocalMessage(message);
        yield providerStreamPart(
          part({ type: "done", reason: "toolUse", message }),
        );
      },
    };

    const chunks = await collect(
      await new ProviderTurnExecutor(adapter).execute(input()),
    );
    const repairs = chunks.filter((chunk) => isLocalStreamChunkOnly(chunk));
    expect(repairs.map((chunk) => chunk.message_type)).toEqual([
      "assistant_message",
    ]);
    expect(repairs[0]).toEqual(
      expect.objectContaining({ content: [{ type: "text", text }] }),
    );

    const storageDir = await mkdtemp(join(tmpdir(), "letta-unstreamed-"));
    try {
      type CanonicalRepair = { id?: string; source_message_id?: string };
      const store = new LocalStore(input().agentId, { storageDir });
      let canonicalRepair: CanonicalRepair | undefined;
      for (const chunk of chunks) {
        const stored = store.appendStreamChunk(
          input().conversationId,
          input().agentId,
          chunk,
        );
        if (isLocalStreamChunkOnly(chunk)) {
          canonicalRepair = stored as unknown as CanonicalRepair;
        }
      }

      // The repair takes the canonical stream identity so a consumer can place
      // it in the same message as the tool call it belongs to.
      expect(canonicalRepair?.id).toMatch(/^ui-msg-\d+$/);
      expect(canonicalRepair?.source_message_id).toBe(canonicalRepair?.id);

      // And the store holds the text once, not twice.
      const rows = new LocalStore(input().agentId, { storageDir })
        .listConversationMessages(input().conversationId, {
          agent_id: input().agentId,
          order: "asc",
        })
        .filter((row) => row.message_type === "assistant_message");
      expect(rows).toHaveLength(1);
      const textBlocks = (
        rows[0]?.content as unknown as
          | Array<{ type: string; text?: string }>
          | undefined
      )?.filter((block) => block.type === "text");
      expect(textBlocks).toEqual([{ type: "text", text }]);
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("completes a partially streamed block instead of repeating it", async () => {
    const message: LocalAssistantMessage = {
      ...assistantMessage(),
      content: [{ type: "text", text: "先休眠，再读目录。" }],
    };
    const adapter: ProviderStreamAdapter = {
      async *stream() {
        yield providerStreamPart(
          part({
            type: "text_delta",
            contentIndex: 0,
            delta: "先休眠，",
            partial: message,
          }),
        );
        yield providerLocalMessage(message);
        yield providerStreamPart(
          part({ type: "done", reason: "stop", message }),
        );
      },
    };

    const chunks = await collect(
      await new ProviderTurnExecutor(adapter).execute(input()),
    );
    const texts: string[] = [];
    let lastAssistantWasRepair = false;
    for (const chunk of chunks) {
      if (chunk.message_type !== "assistant_message") continue;
      lastAssistantWasRepair = isLocalStreamChunkOnly(chunk);
      const content = (chunk as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (
          typeof block === "object" &&
          block !== null &&
          "type" in block &&
          block.type === "text" &&
          "text" in block &&
          typeof block.text === "string"
        ) {
          texts.push(block.text);
        }
      }
    }
    // The delta plus the remainder is exactly the final text, once.
    expect(texts).toEqual(["先休眠，", "再读目录。"]);
    expect(lastAssistantWasRepair).toBe(true);
  });
});
