import { describe, expect, test } from "bun:test";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type { LocalAssistantMessage } from "./local-message";
import {
  attachLocalSegmentIdentity,
  canonicalizeLocalStreamChunk,
} from "./local-stream-chunks";
import type { StoredMessage } from "./local-types";

function assistantMessage(
  id: string,
  content: LocalAssistantMessage["content"],
): LocalAssistantMessage {
  return {
    id,
    role: "assistant",
    content,
    api: "local",
    provider: "local",
    model: "local",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  };
}

function storedChunk(
  id: string,
  messageType: string,
  extra: Record<string, unknown> = {},
): StoredMessage {
  return {
    id,
    date: "2026-11-22T06:53:01.048Z",
    agent_id: "agent-local",
    conversation_id: "default",
    message_type: messageType,
    ...extra,
  } as StoredMessage;
}

describe("local stream chunk identity", () => {
  test("an approval row names the message that owns its tool call", () => {
    // The row keeps the store id it always had; the owning message is named
    // separately so a consumer can merge the two instead of drawing them by
    // arrival order.
    const message = assistantMessage("ui-msg-43", [
      { type: "text", text: "running it" },
      { type: "toolCall", id: "call-1", name: "Bash", arguments: {} },
    ]);
    const chunk = {
      message_type: "approval_request_message",
      tool_call: {
        tool_call_id: "call-1",
        name: "Bash",
        arguments: "{}",
      },
    } as unknown as LettaStreamingResponse;

    const canonical = canonicalizeLocalStreamChunk(
      chunk,
      storedChunk("letta-msg-23", "approval_request_message"),
      message,
    );

    expect(canonical.id).toBe("letta-msg-23");
    expect(canonical.source_message_id).toBe("ui-msg-43");
  });

  test("a streamed text segment names its source message", () => {
    const message = assistantMessage("ui-msg-43", [
      { type: "text", text: "running it" },
    ]);
    const chunk = {
      message_type: "assistant_message",
      content: [{ type: "text", text: "running it" }],
    } as unknown as LettaStreamingResponse;

    const canonical = canonicalizeLocalStreamChunk(
      attachLocalSegmentIdentity(chunk, {
        contentStartIndex: 0,
        useSourceMessageId: true,
      }),
      storedChunk("letta-msg-22", "assistant_message"),
      message,
    );

    expect(canonical.id).toBe("ui-msg-43");
    expect(canonical.source_message_id).toBe("ui-msg-43");
  });

  test("a later text segment keeps its segment id and names the source", () => {
    const message = assistantMessage("ui-msg-45", [
      { type: "thinking", thinking: "plan" },
      { type: "text", text: "中间信息 A" },
    ]);
    const chunk = {
      message_type: "assistant_message",
      content: [{ type: "text", text: "中间信息 A" }],
    } as unknown as LettaStreamingResponse;

    const canonical = canonicalizeLocalStreamChunk(
      attachLocalSegmentIdentity(chunk, {
        contentStartIndex: 1,
        useSourceMessageId: false,
      }),
      storedChunk("letta-msg-30", "assistant_message"),
      message,
    );

    expect(canonical.id).toBe("ui-msg-45:assistant:1");
    expect(canonical.source_message_id).toBe("ui-msg-45");
  });

  test("a row with no owning assistant message keeps its bare identity", () => {
    const chunk = {
      message_type: "approval_request_message",
      tool_call: { tool_call_id: "call-1", name: "Bash", arguments: "{}" },
    } as unknown as LettaStreamingResponse;

    const canonical = canonicalizeLocalStreamChunk(
      chunk,
      storedChunk("letta-msg-23", "approval_request_message"),
      undefined,
    );

    expect(canonical.id).toBe("letta-msg-23");
    expect(canonical.source_message_id).toBeUndefined();
  });
});
