import { randomUUID } from "node:crypto";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Usage,
} from "@earendil-works/pi-ai";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import {
  contextTokensFromLocalUsage,
  estimateLocalContextTokens,
  estimateLocalMessagesTokens,
} from "@/backend/local/local-context-estimate";
import type {
  LocalAssistantMessage,
  LocalMessage,
} from "@/backend/local/local-message";
import type {
  LocalAgentRecord,
  StoredMessage,
} from "@/backend/local/local-store";
import {
  attachLocalMessage,
  attachLocalSegmentIdentity,
  markLocalStateChunkOnly,
  markLocalStreamChunkOnly,
  type ProviderStreamPart,
} from "@/backend/local/local-stream-chunks";
import type { UsageContextBreakdown } from "@/utils/usage-context";
import type {
  HeadlessTurnBody,
  HeadlessTurnExecutor,
  HeadlessTurnExecutorInput,
} from "./headless-turn-executor";
import { normalizeLocalProviderError } from "./local-provider-errors";

const LOCAL_CONTEXT_COMPACTION_RESERVE_TOKENS = 16_384;
const LOCAL_SMALL_CONTEXT_COMPACTION_RESERVE_RATIO = 0.2;

export interface ProviderTurnInput {
  conversationId: string;
  agentId: string;
  agent: LocalAgentRecord;
  systemPrompt?: string;
  body: HeadlessTurnBody;
  history: StoredMessage[];
  uiMessages: LocalMessage[];
  clientTools: unknown[];
  clientSkills: unknown[];
}

/** Provider-request start info emitted at the model-call boundary. */
export interface LlmStartInfo {
  agentId: string;
  conversationId: string;
  model: string;
  messageCount: number;
  contextWindow: number;
}

export interface LlmEndErrorInfo {
  message: string;
  detail: string;
  errorType: "llm_error" | "local_backend_error";
  retryable: boolean;
}

/** Provider-request completion info emitted once a final message is produced. */
export interface LlmEndInfo {
  agentId: string;
  conversationId: string;
  model: string;
  stopReason: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  } | null;
  durationMs: number;
  error?: LlmEndErrorInfo;
}

export type ProviderStreamEvent =
  | { type: "provider-part"; part: ProviderStreamPart }
  | { type: "local-message"; message: LocalMessage }
  | { type: "letta-chunk"; chunk: LettaStreamingResponse }
  | { type: "error"; error: unknown };

export function providerStreamPart(
  part: ProviderStreamPart,
): ProviderStreamEvent {
  return { type: "provider-part", part };
}

export function providerLocalMessage(
  message: LocalMessage,
): ProviderStreamEvent {
  return { type: "local-message", message };
}

export function providerLettaChunk(
  chunk: LettaStreamingResponse,
): ProviderStreamEvent {
  return { type: "letta-chunk", chunk };
}

export interface ProviderStreamAdapter {
  stream(
    input: ProviderTurnInput,
  ):
    | AsyncIterable<ProviderStreamEvent>
    | Promise<AsyncIterable<ProviderStreamEvent>>;
}

class MissingProviderStreamAdapter implements ProviderStreamAdapter {
  async *stream(): AsyncIterable<ProviderStreamEvent> {
    yield {
      type: "error",
      error: new Error(
        "Provider turn adapter is not configured for this dev backend",
      ),
    };
  }
}

function bodyListField(body: HeadlessTurnBody, key: string): unknown[] {
  const value = (body as Record<string, unknown>)[key];
  return Array.isArray(value) ? value : [];
}

export function buildProviderTurnInput(
  input: HeadlessTurnExecutorInput,
): ProviderTurnInput {
  return {
    conversationId: input.conversationId,
    agentId: input.agentId,
    agent: input.agent,
    systemPrompt: input.systemPrompt,
    body: input.body,
    history: input.history,
    uiMessages: input.uiMessages,
    clientTools: input.clientTools ?? bodyListField(input.body, "client_tools"),
    clientSkills: bodyListField(input.body, "client_skills"),
  };
}

function stringifyToolInput(input: unknown): string {
  if (typeof input === "string") return input;
  return JSON.stringify(input ?? {});
}

function createLocalMessageChunk(
  message: LocalMessage,
): LettaStreamingResponse {
  return markLocalStateChunkOnly(
    attachLocalMessage({ message_type: "local_message" }, message),
  ) as unknown as LettaStreamingResponse;
}

function createProviderErrorChunks(error: unknown): LettaStreamingResponse[] {
  const info = normalizeLocalProviderError(error);
  return [
    {
      message_type: "error_message",
      message: info.message,
      detail: info.detail,
      error_type: info.error_type,
      retryable: info.retryable,
    } as unknown as LettaStreamingResponse,
    {
      message_type: "stop_reason",
      stop_reason: info.stop_reason,
    } as LettaStreamingResponse,
  ];
}

export function contextTokensFromUsage(usage: Usage): number | undefined {
  return contextTokensFromLocalUsage(usage);
}

function estimateSerializedTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  try {
    const serialized =
      typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    return Math.ceil(serialized.length / 4);
  } catch {
    return 0;
  }
}

/**
 * The request's parts, in the same 4-bytes-per-token estimate the context floor
 * uses: the compiled system prompt (memory is inside it locally), the
 * transcript, and the tool definitions. The Usage detail screen shows this
 * split; the backend is the only place that can answer it, because the
 * serialized request exists nowhere else.
 *
 * `messages` is the **pure transcript estimate** (`estimateLocalMessagesTokens`),
 * not the anchored whole-request total (`estimateLocalContextTokens`). The
 * anchored number already contains the system prompt, the tools and the previous
 * reply, so using it here counted them twice and the three parts could sum to
 * more than the context window; the pure transcript is the one component that is
 * actually the transcript's own size (T-05 / R-05.3, 47-2 §1.5 #1). Compaction
 * planning and the whole-request total/overflow floor keep the anchored
 * estimator — only this composition changes.
 */
export function estimateProviderContextComposition(
  input: ProviderTurnInput,
): UsageContextBreakdown | undefined {
  const system = estimateSerializedTokens(
    input.systemPrompt ?? input.agent.system,
  );
  const messages = estimateLocalMessagesTokens(input.uiMessages);
  const tools = estimateSerializedTokens(input.clientTools);
  if (system === 0 && messages === 0 && tools === 0) return undefined;
  return { system, messages, tools };
}

export function estimateProviderContextTokens(
  input: ProviderTurnInput,
): number | undefined {
  const contextEstimate = estimateLocalContextTokens(input.uiMessages);
  if (contextEstimate.lastUsageIndex !== null) {
    return contextEstimate.tokens > 0 ? contextEstimate.tokens : undefined;
  }

  const systemPromptTokens = estimateSerializedTokens(
    input.systemPrompt ?? input.agent.system,
  );
  const messageTokens = contextEstimate.tokens;
  const toolTokens = estimateSerializedTokens(input.clientTools);
  const total = systemPromptTokens + messageTokens + toolTokens;
  return total > 0 ? total : undefined;
}

/**
 * Tokens the request cannot shed: the compiled system prompt plus the tool
 * definitions. Compaction rewrites message history, so when this floor alone
 * exceeds the serving context window there is no recovery — every turn would be
 * truncated by the engine before the model ever sees the memory the system
 * prompt carries. Callers use this to fail loudly instead.
 */
export function estimateProviderPromptFloorTokens(
  input: ProviderTurnInput,
): number {
  return (
    estimateSerializedTokens(input.systemPrompt ?? input.agent.system) +
    estimateSerializedTokens(input.clientTools)
  );
}

/**
 * The boundary past which a provider request has no room for its completion.
 *
 * pi-ai first makes an oversized request valid by shrinking its output
 * allowance to `contextWindow - estimatedContext - 4096`, floored at one
 * token. A near-full request can therefore finish with `length` instead of
 * throwing the overflow that would otherwise be reported. Keep the same
 * 16,384-token reserve as Pi's coding-agent harness, capped at 20% for small
 * local windows. This is deliberately based on context usage, not the
 * configured output limit: an intentionally small `max_tokens` value remains a
 * normal provider length stop (the policy preserved by #3355).
 *
 * Upstream references, pinned when #3508 was fixed:
 * - pi-ai clamp: https://github.com/earendil-works/pi/blob/cee5ff7520d8828bed9955ef00419e995d1f91e0/packages/ai/src/api/simple-options.ts#L12-L19
 * - Pi reserve: https://github.com/earendil-works/pi/blob/cee5ff7520d8828bed9955ef00419e995d1f91e0/packages/coding-agent/src/core/compaction/compaction.ts#L128-L137
 * - Pi threshold: https://github.com/earendil-works/pi/blob/cee5ff7520d8828bed9955ef00419e995d1f91e0/packages/coding-agent/src/core/compaction/compaction.ts#L235-L238
 */
export function contextCompactionThreshold(
  contextWindow: number | undefined,
): number | undefined {
  if (
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return undefined;
  }

  const reserveTokens = Math.min(
    LOCAL_CONTEXT_COMPACTION_RESERVE_TOKENS,
    Math.max(
      1,
      Math.floor(contextWindow * LOCAL_SMALL_CONTEXT_COMPACTION_RESERVE_RATIO),
    ),
  );
  return Math.max(0, contextWindow - reserveTokens);
}

/** Advisory share of the window above which a trim is worth offering. */
export const DEFAULT_CONTEXT_SOFT_PRESSURE_RATIO = 0.7;

export type ContextPressureLevel = "ok" | "soft" | "hard";

/**
 * Classify how much of the serving context window a request already occupies.
 *
 * `soft` is advisory only: the CLI uses it to offer a trim before submitting a
 * turn. `hard` is the boundary the local backend refuses to cross without an
 * explicit user trim, because past it the engine either truncates the prompt
 * silently or clamps the completion to a useless one-token `length` stop.
 *
 * `hard` wins whenever both tiers match. A `softRatio` of 1 disables the soft
 * tier, since `hard` is always the lower boundary.
 */
export function contextPressureLevel(input: {
  contextTokens: number | undefined;
  contextWindow: number | undefined;
  softRatio?: number;
  hardThreshold?: number;
}): ContextPressureLevel {
  const { contextTokens, contextWindow } = input;
  if (contextTokens === undefined) return "ok";

  const hardThreshold =
    input.hardThreshold ?? contextCompactionThreshold(contextWindow);
  if (hardThreshold !== undefined && contextTokens > hardThreshold) {
    return "hard";
  }

  const softRatio = input.softRatio ?? DEFAULT_CONTEXT_SOFT_PRESSURE_RATIO;
  if (
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    contextTokens > contextWindow * softRatio
  ) {
    return "soft";
  }
  return "ok";
}

function serializedLength(value: unknown): number {
  if (value === undefined || value === null) return 0;
  try {
    const serialized =
      typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    return serialized.length;
  } catch {
    return 0;
  }
}

// Approximate request payload size in bytes (serialized chars ~= bytes for the
// dominant base64/ASCII content). This intentionally measures bytes, not
// tokens: image/base64 payloads are cheap in provider tokens but can break
// provider transports when the raw request body grows too large. Slightly
// overcounts versus the real request because local message wrappers
// (ids/timestamps/metadata) are included.
export function estimateProviderRequestBytes(
  input: ProviderTurnInput,
): number | undefined {
  const systemPromptBytes = serializedLength(
    input.systemPrompt ?? input.agent.system,
  );
  const messageBytes = serializedLength(input.uiMessages);
  const toolBytes = serializedLength(input.clientTools);
  const total = systemPromptBytes + messageBytes + toolBytes;
  return total > 0 ? total : undefined;
}

function createUsageStatisticsChunk(
  usage: Usage | undefined,
  contextTokensEstimate?: number,
  contextComposition?: UsageContextBreakdown,
): LettaStreamingResponse {
  const promptTokens = usage?.input;
  const completionTokens = usage?.output;
  const totalTokens = usage?.totalTokens;
  const usageContextTokens = usage ? contextTokensFromUsage(usage) : undefined;
  const contextTokens = usageContextTokens ?? contextTokensEstimate;
  const cachedInputTokens = usage?.cacheRead;
  const cacheWriteTokens = usage?.cacheWrite;
  const reasoningTokens = usage?.reasoning;
  // pi-ai priced this request as it finished it. The four buckets are the ones
  // providers bill separately, so they are forwarded rather than collapsed:
  // the usage ledger stores them, and the Usage detail screen shows the split.
  const cost = usage?.cost;
  return {
    message_type: "usage_statistics",
    // Exactly one step is reported per completed provider step: the `done`
    // handler yields this chunk once, so a provider that reports no token
    // usage still counts as a step instead of disappearing from the tally.
    step_count: 1,
    ...(promptTokens !== undefined ? { prompt_tokens: promptTokens } : {}),
    ...(completionTokens !== undefined
      ? { completion_tokens: completionTokens }
      : {}),
    ...(totalTokens !== undefined ? { total_tokens: totalTokens } : {}),
    ...(cachedInputTokens !== undefined
      ? { cached_input_tokens: cachedInputTokens }
      : {}),
    ...(cacheWriteTokens !== undefined
      ? { cache_write_tokens: cacheWriteTokens }
      : {}),
    ...(reasoningTokens !== undefined
      ? { reasoning_tokens: reasoningTokens }
      : {}),
    ...(contextTokens !== undefined ? { context_tokens: contextTokens } : {}),
    ...(cost !== undefined
      ? {
          cost_usd: cost.total,
          cost_input_usd: cost.input,
          cost_output_usd: cost.output,
          cost_cache_read_usd: cost.cacheRead,
          cost_cache_write_usd: cost.cacheWrite,
        }
      : {}),
    // What the request was made of. Only the backend can answer this: the
    // serialized system prompt / transcript / tool list exists here and nowhere
    // after the request is built.
    ...(contextComposition
      ? {
          context_system_tokens: contextComposition.system,
          context_messages_tokens: contextComposition.messages,
          context_tools_tokens: contextComposition.tools,
        }
      : {}),
  } as unknown as LettaStreamingResponse;
}

function errorFromAssistantEvent(part: AssistantMessageEvent): Error {
  if (part.type !== "error") return new Error("Unknown provider stream error");
  return new Error(part.error.errorMessage ?? "Unknown local provider error");
}

type StreamedMessageType = "assistant_message" | "reasoning_message";

function contentMatchesMessageType(
  content: LocalAssistantMessage["content"][number] | undefined,
  messageType: StreamedMessageType,
): boolean {
  if (!content || typeof content !== "object" || !("type" in content)) {
    return false;
  }
  return messageType === "assistant_message"
    ? content.type === "text"
    : content.type === "thinking";
}

function contiguousContentStartIndex(
  partial: AssistantMessage,
  contentIndex: number,
  messageType: StreamedMessageType,
): number {
  let startIndex = contentIndex;
  while (
    startIndex > 0 &&
    contentMatchesMessageType(partial.content[startIndex - 1], messageType)
  ) {
    startIndex -= 1;
  }
  if (messageType === "reasoning_message") {
    for (let index = startIndex; index <= contentIndex; index++) {
      const content = partial.content[index];
      if (content?.type === "thinking" && content.thinking.length > 0) {
        return index;
      }
    }
  }
  return startIndex;
}

function projectsLocalOutput(
  content: LocalAssistantMessage["content"][number],
): boolean {
  if (content.type === "text") return true;
  if (content.type === "thinking") return content.thinking.length > 0;
  return content.type === "toolCall" && typeof content.id === "string";
}

interface ProviderSegmentIdentity {
  otid: string;
  contentStartIndex: number;
  useSourceMessageId: boolean;
}

function identityForContentSegment(
  identities: Map<number, ProviderSegmentIdentity>,
  prefix: string,
  contentIndex: number,
  partial: AssistantMessage,
  messageType: StreamedMessageType,
): ProviderSegmentIdentity {
  const contentStartIndex = contiguousContentStartIndex(
    partial,
    contentIndex,
    messageType,
  );
  const existing = identities.get(contentStartIndex);
  if (existing) return existing;
  const identity = {
    otid: `${prefix}-${contentStartIndex}-${randomUUID()}`,
    contentStartIndex,
    useSourceMessageId:
      messageType === "assistant_message" &&
      !partial.content.slice(0, contentStartIndex).some(projectsLocalOutput),
  };
  identities.set(contentStartIndex, identity);
  return identity;
}

/** The tail of `full` the stream never carried, or `null` when it carried it all. */
function unstreamedRemainder(
  full: string,
  streamed: string | undefined,
): string | null {
  const carried = streamed ?? "";
  if (carried.length >= full.length) return null;
  // The stream and the final message can disagree — a provider may keep start
  // content out of its deltas. Only a prefix relationship proves what is
  // missing; anything else would risk showing the same text twice.
  return full.startsWith(carried) ? full.slice(carried.length) : null;
}

/**
 * Send the content the final message reported but the stream never carried.
 *
 * A provider is free to report a whole content block only in its final message,
 * with no deltas for it. The store keeps that block, so without this repair a
 * consumer sees the text arrive at the end of the turn (or not until it re-reads
 * history) instead of at the end of the step that produced it. Only the part the
 * stream has not carried yet is emitted, so a partially streamed block is
 * completed rather than repeated, and the chunk is wire-only so the store does
 * not append the same text a second time.
 */
function* repairUnstreamedContent(
  message: AssistantMessage,
  streamedText: Map<number, string>,
  streamedThinking: Map<number, string>,
  assistantIdentities: Map<number, ProviderSegmentIdentity>,
  reasoningIdentities: Map<number, ProviderSegmentIdentity>,
): Generator<LettaStreamingResponse> {
  for (const [contentIndex, block] of message.content.entries()) {
    if (block.type === "text") {
      const remainder = unstreamedRemainder(
        block.text,
        streamedText.get(contentIndex),
      );
      if (!remainder) continue;
      const identity = identityForContentSegment(
        assistantIdentities,
        "provider-assistant",
        contentIndex,
        message,
        "assistant_message",
      );
      yield markLocalStreamChunkOnly(
        attachLocalSegmentIdentity(
          {
            message_type: "assistant_message",
            otid: identity.otid,
            content: [{ type: "text", text: remainder }],
          } as LettaStreamingResponse,
          identity,
        ),
      );
      continue;
    }
    if (block.type === "thinking") {
      const remainder = unstreamedRemainder(
        block.thinking,
        streamedThinking.get(contentIndex),
      );
      if (!remainder) continue;
      const identity = identityForContentSegment(
        reasoningIdentities,
        "provider-reasoning",
        contentIndex,
        message,
        "reasoning_message",
      );
      yield markLocalStreamChunkOnly(
        attachLocalSegmentIdentity(
          {
            message_type: "reasoning_message",
            otid: identity.otid,
            reasoning: remainder,
          } as LettaStreamingResponse,
          identity,
        ),
      );
    }
  }
}

function createProviderLettaStream(
  events: AsyncIterable<ProviderStreamEvent>,
  contextTokensEstimate?: number,
  contextComposition?: UsageContextBreakdown,
): Stream<LettaStreamingResponse> {
  const controller = new AbortController();
  return {
    controller,
    async *[Symbol.asyncIterator]() {
      let sawToolCall = false;
      let pendingStopReason: LettaStreamingResponse | undefined;
      let sawUsageStatistics = false;
      const assistantIdentities = new Map<number, ProviderSegmentIdentity>();
      const reasoningIdentities = new Map<number, ProviderSegmentIdentity>();
      // What the stream has already carried, per content block. A provider may
      // report a whole block only in the final message, with no deltas for it;
      // the store keeps it, but a consumer that reads the stream would never
      // receive it. Reading the final message lets us send the remainder
      // instead of leaving content that exists only in storage.
      const streamedText = new Map<number, string>();
      const streamedThinking = new Map<number, string>();
      try {
        for await (const event of events) {
          if (event.type === "error") {
            yield* createProviderErrorChunks(event.error);
            return;
          }

          if (event.type === "local-message") {
            yield createLocalMessageChunk(event.message);
            continue;
          }

          if (event.type === "letta-chunk") {
            yield event.chunk;
            continue;
          }

          const { part } = event;
          if (part.type === "text_delta") {
            const identity = identityForContentSegment(
              assistantIdentities,
              "provider-assistant",
              part.contentIndex,
              part.partial,
              "assistant_message",
            );
            streamedText.set(
              part.contentIndex,
              `${streamedText.get(part.contentIndex) ?? ""}${part.delta}`,
            );
            yield attachLocalSegmentIdentity(
              {
                message_type: "assistant_message",
                otid: identity.otid,
                content: [{ type: "text", text: part.delta }],
              } as LettaStreamingResponse,
              identity,
            );
            continue;
          }

          if (part.type === "thinking_delta") {
            const identity = identityForContentSegment(
              reasoningIdentities,
              "provider-reasoning",
              part.contentIndex,
              part.partial,
              "reasoning_message",
            );
            streamedThinking.set(
              part.contentIndex,
              `${streamedThinking.get(part.contentIndex) ?? ""}${part.delta}`,
            );
            yield attachLocalSegmentIdentity(
              {
                message_type: "reasoning_message",
                otid: identity.otid,
                reasoning: part.delta,
              } as LettaStreamingResponse,
              identity,
            );
            continue;
          }

          if (part.type === "toolcall_end") {
            sawToolCall = true;
            yield {
              message_type: "approval_request_message",
              tool_call: {
                tool_call_id: part.toolCall.id,
                name: part.toolCall.name,
                arguments: stringifyToolInput(part.toolCall.arguments),
              },
            } as LettaStreamingResponse;
            continue;
          }

          if (part.type === "done") {
            yield* repairUnstreamedContent(
              part.message,
              streamedText,
              streamedThinking,
              assistantIdentities,
              reasoningIdentities,
            );
            if (!sawUsageStatistics) {
              sawUsageStatistics = true;
              yield createUsageStatisticsChunk(
                part.message.usage,
                contextTokensEstimate,
                contextComposition,
              );
            }
            pendingStopReason = {
              message_type: "stop_reason",
              stop_reason:
                sawToolCall || part.reason === "toolUse"
                  ? "requires_approval"
                  : part.reason === "length"
                    ? "max_tokens_exceeded"
                    : "end_turn",
            } as LettaStreamingResponse;
            continue;
          }

          if (part.type === "error") {
            yield* createProviderErrorChunks(errorFromAssistantEvent(part));
            return;
          }
        }
        if (pendingStopReason) {
          yield pendingStopReason;
        } else if (sawToolCall) {
          yield {
            message_type: "stop_reason",
            stop_reason: "requires_approval",
          } as LettaStreamingResponse;
        }
      } catch (error) {
        yield* createProviderErrorChunks(error);
      }
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

export class ProviderTurnExecutor implements HeadlessTurnExecutor {
  constructor(
    private readonly adapter: ProviderStreamAdapter = new MissingProviderStreamAdapter(),
  ) {}

  async execute(input: HeadlessTurnExecutorInput) {
    const providerInput = buildProviderTurnInput(input);
    const events = await this.adapter.stream(providerInput);
    return createProviderLettaStream(
      events,
      estimateProviderContextTokens(providerInput),
      estimateProviderContextComposition(providerInput),
    );
  }
}
