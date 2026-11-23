import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type { LocalMessage } from "./local-message";
import { canonicalizeLocalStreamChunk } from "./local-stream-chunks";
import type { StoredMessage } from "./local-types";

/**
 * Name a wire-only chunk without applying it to the conversation.
 *
 * `appendStreamChunk` does two things: it applies the chunk to the local
 * messages, and it rewrites the chunk's id to the canonical stream identity.
 * A repair chunk must do only the second — the provider's final snapshot
 * already put that block in the store, so applying it again would append the
 * same text twice — but a consumer still needs the canonical id and
 * `source_message_id` to place it in the right message.
 *
 * The stored row handed to the canonicalizer is a stand-in: naming uses the
 * chunk's segment identity, so only the agent/conversation/date fields of the
 * stand-in are ever read.
 */
export function canonicalizeWireOnlyChunk(
  chunk: LettaStreamingResponse,
  params: {
    agentId: string;
    conversationId: string;
    message: LocalMessage | undefined;
  },
): LettaStreamingResponse {
  const storedChunk = {
    id: "wire-only",
    date: (chunk as { date?: string }).date ?? new Date().toISOString(),
    agent_id: params.agentId,
    conversation_id: params.conversationId,
    message_type: (chunk as { message_type?: string }).message_type,
  } as StoredMessage;
  return canonicalizeLocalStreamChunk(
    chunk,
    storedChunk,
    params.message,
  ) as unknown as LettaStreamingResponse;
}
