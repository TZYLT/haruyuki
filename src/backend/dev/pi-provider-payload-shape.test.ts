import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, KnownProvider } from "@earendil-works/pi-ai";
import { LocalPiModelsRuntime } from "@/backend/dev/pi-models-runtime";
import {
  PI_TUI_DEFAULT_MODEL_IDS,
  resolveLocalModel,
} from "@/backend/dev/pi-provider-registry";
import {
  PiStreamAdapter,
  type PiStreamFunction,
} from "@/backend/dev/pi-stream-adapter";
import type { ProviderTurnInput } from "@/backend/dev/provider-turn-executor";
import { emptyLocalUsage } from "@/backend/local/local-message";
import { createOrUpdateLocalProvider } from "@/backend/local/local-provider-auth-store";

/**
 * Payload-shape pin for the three provider chains the local backend actually
 * sends: Anthropic Messages, OpenAI Responses, and OpenAI-compatible
 * (DeepSeek). Each case runs the real pi-ai dispatch (`Models.streamSimple`)
 * with a fake `fetch` that records the serialized request body and answers
 * 400, so pi-ai stops after building the payload. No network request is made.
 *
 * These assertions exist to make a payload change (a field moving, a provider
 * envelope being swapped, a capability gate disappearing) fail here instead of
 * in a turn. They pin pi-ai 1.5.2 behavior; when the dependency changes, a
 * failure means re-check its provider modules, not that this test invented a
 * contract.
 */

const SYSTEM_PROMPT = "You are a payload-shape probe.";
const USER_TURN_1 = "Hello from the user.";
const ASSISTANT_TURN = "Hello from the assistant.";
const USER_TURN_2 = "What comes next?";
const MAX_TOKENS = 2048;
const TEMPERATURE = 0.3;
const CONVERSATION_ID = "payload-shape-conversation";
const LOOKUP_TOOL = {
  name: "lookup",
  description: "Look up a value.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
};

interface CaptureCase {
  provider: KnownProvider;
  providerType: string;
  providerName: string;
  api: Api;
}

const ANTHROPIC: CaptureCase = {
  provider: "anthropic",
  providerType: "anthropic",
  providerName: "lc-anthropic",
  api: "anthropic-messages",
};

const OPENAI: CaptureCase = {
  provider: "openai",
  providerType: "openai",
  providerName: "lc-openai",
  api: "openai-responses",
};

const DEEPSEEK: CaptureCase = {
  provider: "deepseek",
  providerType: "deepseek",
  providerName: "deepseek",
  api: "openai-completions",
};

interface CapturedRequest {
  body: Record<string, unknown>;
  calls: number;
}

function expectedModelId(provider: KnownProvider): string {
  const modelId = PI_TUI_DEFAULT_MODEL_IDS[provider];
  if (!modelId) {
    throw new Error(`No Pi TUI default model registered for ${provider}.`);
  }
  return modelId;
}

function defaultHandle(provider: KnownProvider): string {
  const handle = resolveLocalModel(provider);
  if (!handle) {
    throw new Error(`No default model handle registered for ${provider}.`);
  }
  return handle;
}

function captureFetch(sink: {
  body?: Record<string, unknown>;
  calls: number;
}): typeof fetch {
  return (async (
    _input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    sink.calls += 1;
    sink.body = JSON.parse(String(init?.body ?? "{}")) as Record<
      string,
      unknown
    >;
    return new Response(
      JSON.stringify({
        error: {
          message: "captured request without inference",
          type: "invalid_request_error",
        },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

function turnInput(captureCase: CaptureCase): ProviderTurnInput {
  const modelId = expectedModelId(captureCase.provider);
  return {
    conversationId: CONVERSATION_ID,
    agentId: "agent-payload-shape",
    agent: {
      id: "agent-payload-shape",
      name: "Payload shape probe",
      description: null,
      system: SYSTEM_PROMPT,
      tags: [],
      model: defaultHandle(captureCase.provider),
      model_settings: {
        reasoning_effort: "high",
        max_tokens: MAX_TOKENS,
        sampling_params: { temperature: TEMPERATURE },
      },
    },
    body: { messages: [] } as never,
    history: [],
    uiMessages: [
      { id: "user-1", role: "user", content: USER_TURN_1, timestamp: 1 },
      {
        id: "assistant-1",
        role: "assistant",
        content: [{ type: "text", text: ASSISTANT_TURN }],
        api: captureCase.api,
        provider: captureCase.provider,
        model: modelId,
        usage: emptyLocalUsage(),
        stopReason: "stop",
        timestamp: 2,
      },
      { id: "user-2", role: "user", content: USER_TURN_2, timestamp: 3 },
    ],
    clientTools: [LOOKUP_TOOL],
    clientSkills: [],
  };
}

async function captureProviderRequest(
  captureCase: CaptureCase,
): Promise<CapturedRequest> {
  const storageDir = await mkdtemp(join(tmpdir(), "pi-payload-shape-"));
  const sink: { body?: Record<string, unknown>; calls: number } = {
    calls: 0,
  };
  try {
    await createOrUpdateLocalProvider({
      storageDir,
      providerType: captureCase.providerType,
      providerName: captureCase.providerName,
      apiKey: "payload-shape-test-key",
    });
    const modelsRuntime = new LocalPiModelsRuntime({ storageDir });
    // Same dispatch the adapter uses by default (`Models.streamSimple`); only
    // the transport is replaced, so the body under test is the real one.
    const stream: PiStreamFunction = (model, context, options) =>
      modelsRuntime.streamSimple(model, context, {
        ...options,
        fetch: captureFetch(sink),
      });
    const adapter = new PiStreamAdapter({
      modelsRuntime,
      localProviderAuthStorageDir: storageDir,
      stream,
    });

    try {
      for await (const _event of adapter.stream(turnInput(captureCase))) {
        // Drain to the provider boundary; the fake 400 stops the request.
      }
    } catch {
      // The transport-level 400 is the stop signal, not the assertion target.
    }

    if (!sink.body) {
      throw new Error(
        `No request body captured for provider "${captureCase.provider}".`,
      );
    }
    return { body: sink.body, calls: sink.calls };
  } finally {
    await rm(storageDir, { recursive: true, force: true });
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      typeof block === "object" && block !== null && "text" in block
        ? String((block as { text: unknown }).text)
        : "",
    )
    .join("");
}

function messagesOf(
  body: Record<string, unknown>,
): Array<Record<string, unknown>> {
  return (body.messages ?? []) as Array<Record<string, unknown>>;
}

function effortValues(body: Record<string, unknown>): unknown[] {
  const records: unknown[] = [body, ...messagesOf(body)];
  return records.flatMap((record) => {
    if (typeof record !== "object" || record === null) return [];
    const outputConfig = (record as Record<string, unknown>).output_config;
    if (typeof outputConfig !== "object" || outputConfig === null) return [];
    return [(outputConfig as Record<string, unknown>).effort];
  });
}

describe("pi provider payload shape", () => {
  test("Anthropic keeps the Messages envelope and its content-block shape", async () => {
    const { body, calls } = await captureProviderRequest(ANTHROPIC);

    expect(calls).toBe(1);
    expect(body.model).toBe(expectedModelId("anthropic"));
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(MAX_TOKENS);
    expect(body).not.toHaveProperty("input");

    const messages = messagesOf(body);
    // pi-ai 1.5.2 appends the turn's system update (effort/capability changes)
    // as a trailing system message after the replayed history.
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "system",
    ]);
    expect(contentText(messages[0]?.content)).toBe(USER_TURN_1);
    expect(contentText(messages[1]?.content)).toBe(ASSISTANT_TURN);
    expect(contentText(messages[2]?.content)).toBe(USER_TURN_2);
    // Anthropic history carries content blocks, not OpenAI plain strings.
    expect(Array.isArray(messages[1]?.content)).toBe(true);

    expect(body.system).toEqual([
      expect.objectContaining({ type: "text", text: SYSTEM_PROMPT }),
    ]);
    expect(body.thinking).toMatchObject({ type: "adaptive" });
    expect(effortValues(body)).toContain("high");
    // Extended thinking is enabled for this model, so pi-ai drops temperature
    // even though sampling_params carried one.
    expect(body.temperature).toBeUndefined();

    const tools = (body.tools ?? []) as Array<Record<string, unknown>>;
    const lookup = tools.find((tool) => tool.name === "lookup");
    expect(lookup).toMatchObject({
      input_schema: expect.objectContaining({ type: "object" }),
    });
    expect(lookup).not.toHaveProperty("parameters");
  });

  test("OpenAI Responses uses the input-item envelope, not chat messages", async () => {
    const { body, calls } = await captureProviderRequest(OPENAI);

    expect(calls).toBe(1);
    expect(body.model).toBe(expectedModelId("openai"));
    expect(body.stream).toBe(true);
    expect(body.store).toBe(false);
    expect(body.prompt_cache_key).toBe(CONVERSATION_ID);
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(body.include).toContain("reasoning.encrypted_content");
    expect(body.temperature).toBe(TEMPERATURE);
    expect(body).not.toHaveProperty("messages");

    const items = (body.input ?? []) as Array<Record<string, unknown>>;
    const toolItem = items.find((item) => Array.isArray(item.tools));
    expect(toolItem).toMatchObject({ role: "developer" });
    expect(toolItem?.tools).toEqual([
      expect.objectContaining({
        type: "function",
        name: "lookup",
        parameters: expect.objectContaining({ type: "object" }),
      }),
    ]);

    const conversation = items.filter((item) => !Array.isArray(item.tools));
    expect(conversation.map((item) => item.role)).toEqual([
      "developer",
      "user",
      "assistant",
      "user",
    ]);
    expect(conversation[0]?.content).toBe(SYSTEM_PROMPT);
    expect(conversation[1]?.content).toEqual([
      expect.objectContaining({ type: "input_text", text: USER_TURN_1 }),
    ]);
    expect(conversation[2]).toMatchObject({
      type: "message",
      content: [
        expect.objectContaining({ type: "output_text", text: ASSISTANT_TURN }),
      ],
    });
    expect(conversation[3]?.content).toEqual([
      expect.objectContaining({ type: "input_text", text: USER_TURN_2 }),
    ]);
  });

  test("DeepSeek keeps the OpenAI-compatible chat envelope", async () => {
    const { body, calls } = await captureProviderRequest(DEEPSEEK);

    expect(calls).toBe(1);
    expect(body.model).toBe(expectedModelId("deepseek"));
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.max_tokens).toBe(MAX_TOKENS);
    expect(body.temperature).toBe(TEMPERATURE);
    expect(body.thinking).toEqual({ type: "enabled" });
    expect(body.reasoning_effort).toBe("high");
    expect(body).not.toHaveProperty("input");
    expect(body).not.toHaveProperty("prompt_cache_key");

    const messages = messagesOf(body);
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    // OpenAI-compatible history flattens single text blocks to plain strings.
    expect(messages[0]?.content).toBe(SYSTEM_PROMPT);
    expect(messages[1]?.content).toBe(USER_TURN_1);
    expect(messages[2]?.content).toBe(ASSISTANT_TURN);
    expect(messages[3]?.content).toBe(USER_TURN_2);

    const tools = (body.tools ?? []) as Array<Record<string, unknown>>;
    expect(tools[0]).toMatchObject({
      type: "function",
      function: expect.objectContaining({
        name: "lookup",
        parameters: expect.objectContaining({ type: "object" }),
      }),
    });
    expect(tools[0]).not.toHaveProperty("input_schema");
  });
});
