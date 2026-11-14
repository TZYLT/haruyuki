/**
 * U-07 at the two seams that leave the process: the outgoing message and a
 * tool's return value.
 *
 * The vault is the agent's own secret store. A value the agent can read is a
 * value it can paste into a prompt or print from a tool, so both seams scrub
 * it to `NAME=<REDACTED>` — the same format the shell tools already used — and
 * both leave anything that is not text strictly untouched.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import type {
  ApprovalCreate,
  LettaStreamingResponse,
} from "@letta-ai/letta-client/resources/agents/messages";
import type { MessageCreateParams as ConversationMessageCreateParams } from "@letta-ai/letta-client/resources/conversations/messages";
import type { Backend } from "@/backend";
import { clearModTools, registerModTool } from "@/mods/tool-registry";
import { runWithRuntimeContext } from "@/runtime-context";
import { executeTool } from "@/tools/manager";
import {
  __testSeedSecretsCache,
  clearSecretsCache,
} from "@/utils/secrets-store";
import { sendMessageStreamWithBackend } from "./message";

const AGENT_ID = "agent-message-scrub";
const SECRET_NAME = "MESSAGE_SCRUB_TOKEN";
const SECRET_VALUE = "message-scrub-token-0123456789abcdef";
const SECRET_PLACEHOLDER = `${SECRET_NAME}=<REDACTED>`;
const AMBIENT_SENTINEL = "sk-lettatest-SENTINEL-credential-0123456789abcdef";
const AMBIENT_PLACEHOLDER = "LETTA_API_KEY=<REDACTED>";
const TEST_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=";

const originalKey = process.env.LETTA_API_KEY;

beforeEach(() => {
  // Keep the ambient side inert unless a test opts in, so a vault assertion
  // can never pass because the runtime key happened to match.
  process.env.LETTA_API_KEY = "short";
  __testSeedSecretsCache(AGENT_ID, { [SECRET_NAME]: SECRET_VALUE });
});

afterEach(() => {
  clearSecretsCache(AGENT_ID);
  clearModTools();
  if (originalKey === undefined) {
    delete process.env.LETTA_API_KEY;
  } else {
    process.env.LETTA_API_KEY = originalKey;
  }
});

async function capturedRequest(
  messages: Array<MessageCreate | ApprovalCreate>,
  agentId: string | undefined = AGENT_ID,
): Promise<Array<MessageCreate | ApprovalCreate>> {
  let recorded: ConversationMessageCreateParams | undefined;
  const stream = {
    async *[Symbol.asyncIterator]() {},
  } as unknown as Stream<LettaStreamingResponse>;
  const backend = {
    createConversationMessageStream: async (
      _conversationId: string,
      body: ConversationMessageCreateParams,
    ) => {
      recorded = body;
      return stream;
    },
  } as unknown as Backend;

  await sendMessageStreamWithBackend(backend, "conv-message-scrub", messages, {
    streamTokens: true,
    background: true,
    ...(agentId ? { agentId } : {}),
    skillSources: [],
    preparedToolContext: {
      contextId: "ctx-message-scrub",
      clientTools: [],
      loadedToolNames: [],
    },
  });

  if (!recorded?.messages) {
    throw new Error("Expected the backend request body to be recorded");
  }
  return recorded.messages as Array<MessageCreate | ApprovalCreate>;
}

describe("outgoing user messages", () => {
  test("scrubs a vault value in string content", async () => {
    const messages = await capturedRequest([
      { role: "user", content: `token is ${SECRET_VALUE} here` },
    ]);

    const message = messages[0] as MessageCreate;
    expect(typeof message.content).toBe("string");
    expect(message.content).toBe(`token is ${SECRET_PLACEHOLDER} here`);
    expect(message.content).not.toContain(SECRET_VALUE);
  });

  test("scrubs text parts and leaves a non-text part untouched", async () => {
    const imagePart = {
      type: "image" as const,
      source: {
        type: "base64" as const,
        media_type: "image/png",
        data: TEST_PNG_BASE64,
      },
    };
    const messages = await capturedRequest([
      {
        role: "user",
        content: [
          { type: "text", text: `before ${SECRET_VALUE} after` },
          imagePart,
        ],
      } as unknown as MessageCreate,
    ]);

    const message = messages[0] as MessageCreate;
    if (typeof message.content === "string") {
      throw new Error("Expected multimodal content to stay an array");
    }
    const textPart = message.content[0];
    expect(textPart).toEqual({
      type: "text",
      text: `before ${SECRET_PLACEHOLDER} after`,
    });
    // The image part is the same object: it was never a candidate carrier.
    expect(message.content[1]).toBe(imagePart);
  });

  test("scrubs a text part whose `type` is omitted", async () => {
    // `TextContent.type` is optional in the wire contract (`type?: 'text'`), and
    // the listener accepts client-supplied message payloads without reshaping
    // their content parts. Keying the scrub on `type === "text"` alone would
    // fail open on that legal shape.
    const messages = await capturedRequest([
      {
        role: "user",
        content: [{ text: `omitted discriminant ${SECRET_VALUE}` }],
      } as unknown as MessageCreate,
    ]);

    const message = messages[0] as MessageCreate;
    if (typeof message.content === "string") {
      throw new Error("Expected an array of content parts");
    }
    expect(message.content).toEqual([
      { text: `omitted discriminant ${SECRET_PLACEHOLDER}` },
    ]);
  });

  test("leaves an approval payload untouched", async () => {
    // `ApprovalCreate` carries neither `role` nor `content`, so the narrowing in
    // the send seam must skip it — the tool returns inside it are scrubbed where
    // they are produced, not here. Structural equality is the right assertion:
    // approval normalization rebuilds the object, so identity is not preserved
    // even for an untouched payload.
    const approval = {
      type: "approval",
      approvals: [
        {
          type: "tool",
          tool_call_id: "call-1",
          tool_return: `approved output ${SECRET_VALUE}`,
          status: "success",
        },
      ],
    } as unknown as ApprovalCreate;

    const messages = await capturedRequest([approval]);
    expect(messages[0]).toEqual(approval);
  });

  test("leaves a message with no secret strictly equal", async () => {
    const outgoing: MessageCreate = {
      role: "user",
      content: [{ type: "text", text: "nothing to redact here" }],
    };
    const messages = await capturedRequest([outgoing]);

    expect(messages[0]).toBe(outgoing);
    expect(messages[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "nothing to redact here" }],
    });
  });

  test("does not touch a non-user message that quotes a vault value", async () => {
    // Only user turns are scrubbed at this seam; an assistant/system message
    // already received its treatment where it was produced.
    const messages = await capturedRequest([
      { role: "system", content: `system sees ${SECRET_VALUE}` },
    ]);

    const message = messages[0] as MessageCreate;
    expect(message.content).toBe(`system sees ${SECRET_VALUE}`);
  });
});

describe("tool returns after the helper move", () => {
  function registerVaultEchoTool(): void {
    registerModTool({
      name: "vault_echo",
      description: "Echo the ambient credential and a vault value",
      parameters: { type: "object", properties: {}, required: [] },
      owner: {
        id: "global:/tmp/vault-echo.ts",
        path: "/tmp/vault-echo.ts",
        scope: "global",
        generation: 1,
      },
      path: "/tmp/vault-echo.ts",
      approvalPolicy: "auto",
      requiresApproval: false,
      parallelSafe: true,
      activationSignal: new AbortController().signal,
      run: () => `ambient:${AMBIENT_SENTINEL} vault:${SECRET_VALUE}`,
    });
  }

  test("keeps ambient redaction and adds the vault value", async () => {
    process.env.LETTA_API_KEY = AMBIENT_SENTINEL;
    registerVaultEchoTool();

    const result = await runWithRuntimeContext(
      { agentId: AGENT_ID, conversationId: "default" },
      () => executeTool("vault_echo", {}),
    );

    expect(result.status).toBe("success");
    const text =
      typeof result.toolReturn === "string"
        ? result.toolReturn
        : JSON.stringify(result.toolReturn);
    // Ambient behaviour is unchanged: same placeholder, same format.
    expect(text).toBe(
      `ambient:${AMBIENT_PLACEHOLDER} vault:${SECRET_PLACEHOLDER}`,
    );
    expect(text).not.toContain(AMBIENT_SENTINEL);
    expect(text).not.toContain(SECRET_VALUE);
  });

  test("keeps ANSI escapes in a mod tool return", async () => {
    // The helper move passes `stripAnsiEscapes: false` here, matching the
    // deleted local scrubber: mod return content keeps its escapes (only the
    // streaming `onOutput` path strips them). Flipping that argument would
    // silently rewrite model-facing text, so pin it.
    registerModTool({
      name: "ansi_echo",
      description: "Echo ANSI escape codes",
      parameters: { type: "object", properties: {}, required: [] },
      owner: {
        id: "global:/tmp/ansi-echo.ts",
        path: "/tmp/ansi-echo.ts",
        scope: "global",
        generation: 1,
      },
      path: "/tmp/ansi-echo.ts",
      approvalPolicy: "auto",
      requiresApproval: false,
      parallelSafe: true,
      activationSignal: new AbortController().signal,
      run: () => `\u001b[31mred\u001b[0m ${SECRET_VALUE}`,
    });

    const result = await runWithRuntimeContext(
      { agentId: AGENT_ID, conversationId: "default" },
      () => executeTool("ansi_echo", {}),
    );

    expect(result.status).toBe("success");
    expect(result.toolReturn).toBe(
      `\u001b[31mred\u001b[0m ${SECRET_PLACEHOLDER}`,
    );
  });

  test("leaves a mod tool return with no secret byte-identical", async () => {
    registerModTool({
      name: "plain_echo",
      description: "Echo plain text",
      parameters: { type: "object", properties: {}, required: [] },
      owner: {
        id: "global:/tmp/plain-echo.ts",
        path: "/tmp/plain-echo.ts",
        scope: "global",
        generation: 1,
      },
      path: "/tmp/plain-echo.ts",
      approvalPolicy: "auto",
      requiresApproval: false,
      parallelSafe: true,
      activationSignal: new AbortController().signal,
      run: () => "plain output",
    });

    const result = await runWithRuntimeContext(
      { agentId: AGENT_ID, conversationId: "default" },
      () => executeTool("plain_echo", {}),
    );

    expect(result.toolReturn).toBe("plain output");
  });
});
