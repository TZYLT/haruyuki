/**
 * `SendAgentMessage` — leave a message for another agent (U-22). Delivery has two
 * states, tried in this order:
 *
 * 1. **In-process target** (channel A): `utils/agent-message-delivery` lets the
 *    active websocket listener queue the text for a target conversation runtime
 *    it already owns. The tool does not know about the listener; it only sees
 *    `"delivered"` or `"unavailable"`.
 * 2. **Otherwise** (channel C): the text goes into the target's pending-message
 *    queue (`agent/agent-notes.ts`), and the target consumes it at the start of
 *    its next turn.
 *
 * Not a memory write, not a live reply channel, not a forwarder: addressing the
 * calling agent, or re-sending a turn that arrived as a forwarded message
 * (`hop > 1`), is refused. Reaching a target in another process is not promised.
 * Layer: `tools/`, never the Cloud egress.
 */

import { createHash } from "node:crypto";
import {
  AGENT_NOTE_MAX_TEXT_CHARS,
  appendAgentNote,
} from "@/agent/agent-notes";
import { getConversationId } from "@/agent/context";
import { validateAddress } from "@/backend/api/agent-message";
import { getRuntimeContext } from "@/runtime-context";
import { getRuntimeExecutionEnv } from "@/runtime-execution-settings";
import {
  type AgentMessageDelivery,
  type AgentMessageDeliveryResult,
  deliverAgentMessage,
} from "@/utils/agent-message-delivery";
import { getErrorMessage } from "@/utils/error";

const TOOL_NAME = "SendAgentMessage";
/** Incoming-forward marker. Turn setup sets it per turn; the tool only reads it. */
const HOP_ENV = "HARUYUKI_AGENT_MESSAGE_HOP";
const NO_TARGET_ERROR =
  "no parent or target to send to. Pass agent_id (or conversation_id), or call this from an agent turn that has a parent.";
const NO_AGENT_ERROR =
  "no target agent could be resolved. Pass agent_id as well.";
const NO_SENDER_ERROR =
  "this execution context has no agent identity, so the target cannot answer you and the message cannot be deduplicated. Call it inside an agent turn.";
const SELF_ERROR =
  "you cannot send a message to yourself. Your own reply already reaches whoever is waiting; answer normally instead.";
const HOP_ERROR =
  "a forwarded message cannot be forwarded again. Answer the sender of this turn instead of relaying it onward.";
const MISSING_MESSAGE_ERROR = `"message" is required — the text to deliver (1–${AGENT_NOTE_MAX_TEXT_CHARS} characters).`;
/**
 * Agent-id prefixes of the external coding workers (D-09). They are steered
 * through their own session helpers (`sendClaudeMessage`, `sendCodexMessage`,
 * the OpenCode session), not through a haruyuki agent's note queue, so they are
 * out of scope here by design. Spelled out locally rather than imported: the
 * module that owns them also pulls the reminders engine, which this tool has no
 * business depending on.
 */
const EXTERNAL_WORKER_PREFIXES = ["claude_", "codex_", "opencode_"] as const;
const EXTERNAL_WORKER_ERROR = (agentId: string): string =>
  `${JSON.stringify(agentId)} is an external coding worker, not a haruyuki agent. This tool only reaches agents; steer a Claude Code, Codex or OpenCode worker through the Agent tool instead.`;
const DELAYED_NOTE =
  "The target is not running in this process, so it reads the message at the start of its next turn. That is not a live reply: do not wait for one, and do not resend it.";
const REFUSED_ERROR = (target: string): string =>
  `${target} is a hidden conversation, which is read-only: nothing was sent, and the message was not queued either. Message the agent by its ordinary conversation instead.`;
const IN_PROCESS_NOTE =
  "The message is queued for that target's next turn in this process. That is not a live reply: do not wait for one, and do not resend it.";

export interface SendAgentMessageArgs {
  message?: unknown;
  agent_id?: unknown;
  conversation_id?: unknown;
}

export type SendAgentMessageTarget = {
  agentId: string;
  conversationId?: string;
};

export type SendAgentMessageToolResult = {
  content: string;
  status: "success" | "error";
  /** `queued` = in-process listener queue; `notes` = the target's next-turn queue. */
  delivered?: "queued" | "notes";
  target?: SendAgentMessageTarget;
  noteId?: string;
  duplicate?: boolean;
};

/**
 * `env` replaces the ambient environment; tests pass a plain object. `deliver`
 * replaces the process-wide seam so a test can pin one delivery state without
 * registering a listener.
 */
export type SendAgentMessageDeps = {
  env?: NodeJS.ProcessEnv;
  deliver?: (
    message: AgentMessageDelivery,
  ) => Promise<AgentMessageDeliveryResult>;
};

function errorResult(content: string): SendAgentMessageToolResult {
  return { content: `${TOOL_NAME}: ${content}`, status: "error" };
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

function readArg(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** env first, then the turn scope the other in-process tools read. */
function resolveSenderAgentId(env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = envValue(env, "HARUYUKI_AGENT_ID");
  if (fromEnv !== undefined) return fromEnv;
  const runtime = getRuntimeContext()?.agentId;
  return typeof runtime === "string" && runtime.length > 0
    ? runtime
    : undefined;
}

function resolveSenderConversationId(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const fromEnv = envValue(env, "HARUYUKI_CONVERSATION_ID");
  if (fromEnv !== undefined) return fromEnv;
  return (
    getRuntimeContext()?.conversationId || getConversationId() || undefined
  );
}

/** `validateAddress` rejects this fork's `local-conv-<uuid>` ids; accept both. */
function normalizeConversationId(value: string): string {
  if (value === "default" || /^local-conv-[A-Za-z0-9-]+$/.test(value)) {
    return value;
  }
  return validateAddress(value, "conversation") ?? value;
}

type TargetResolution =
  | { ok: true; target: SendAgentMessageTarget }
  | { ok: false; error: string };

/** Explicit target, else the launching parent; the queue is keyed by the target agent. */
function resolveTarget(
  args: SendAgentMessageArgs,
  env: NodeJS.ProcessEnv,
): TargetResolution {
  const explicitAgent = readArg(args.agent_id);
  const explicitConversation = readArg(args.conversation_id);
  // Checked before the shared validator, which would also reject these — but as
  // "Invalid agent ID", which invites the model to retry with another spelling
  // instead of using the tool that can actually steer the worker.
  if (
    explicitAgent !== undefined &&
    EXTERNAL_WORKER_PREFIXES.some((prefix) => explicitAgent.startsWith(prefix))
  ) {
    return { ok: false, error: EXTERNAL_WORKER_ERROR(explicitAgent) };
  }
  let agentId: string | undefined;
  let conversationId: string | undefined;
  try {
    if (explicitAgent !== undefined) {
      agentId = validateAddress(explicitAgent, "agent") ?? undefined;
    }
    if (explicitConversation !== undefined) {
      conversationId = normalizeConversationId(explicitConversation);
    }
  } catch (error) {
    return { ok: false, error: getErrorMessage(error) };
  }
  const parentAgentId = envValue(env, "HARUYUKI_PARENT_AGENT_ID");
  const parentConversationId = envValue(env, "HARUYUKI_PARENT_CONVERSATION_ID");
  if (agentId === undefined && conversationId === undefined) {
    if (parentAgentId === undefined && parentConversationId === undefined) {
      return { ok: false, error: NO_TARGET_ERROR };
    }
    agentId = parentAgentId;
    conversationId = parentConversationId;
  }
  if (agentId === undefined && conversationId !== undefined) {
    if (
      parentAgentId === undefined ||
      parentConversationId !== conversationId
    ) {
      const error = `the pending-message queue is keyed by the target agent, and conversation ${conversationId} does not say which agent owns it. Pass agent_id as well.`;
      return { ok: false, error };
    }
    agentId = parentAgentId;
  }
  if (agentId === undefined) return { ok: false, error: NO_AGENT_ERROR };
  return conversationId !== undefined
    ? { ok: true, target: { agentId, conversationId } }
    : { ok: true, target: { agentId } };
}

/**
 * Without a turn id the target joins the seed, so `text + target` still dedupes.
 *
 * The parts are JSON-encoded rather than colon-joined: a `":"` separator makes
 * `("agent-1", "conv-9:hi")` and `("agent-1:conv-9", "hi")` hash identically, so
 * a text that happens to start with a conversation id would be silently treated
 * as a retry of a different send and dropped.
 */
function messageIdFor(
  senderAgentId: string,
  seed: string,
  text: string,
): string {
  return createHash("sha1")
    .update(JSON.stringify([senderAgentId, seed, text]))
    .digest("hex");
}

/** Queue one message and report what happened; the result never echoes the text. */
export async function send_agent_message(
  args: SendAgentMessageArgs,
  deps: SendAgentMessageDeps = {},
): Promise<SendAgentMessageToolResult> {
  if (typeof args.message !== "string") {
    return errorResult(MISSING_MESSAGE_ERROR);
  }
  const text = args.message.trim();
  if (text.length === 0) return errorResult('"message" must not be empty.');
  if (text.length > AGENT_NOTE_MAX_TEXT_CHARS) {
    const error = `"message" is ${text.length} characters; the limit is ${AGENT_NOTE_MAX_TEXT_CHARS}. Nothing was sent — shorten it or split it into several messages.`;
    return errorResult(error);
  }

  const env = deps.env ?? process.env;
  const senderAgentId = resolveSenderAgentId(env);
  if (senderAgentId === undefined) return errorResult(NO_SENDER_ERROR);
  const resolved = resolveTarget(args, env);
  if (!resolved.ok) return errorResult(resolved.error);
  const target = resolved.target;
  if (target.agentId === senderAgentId) return errorResult(SELF_ERROR);
  // Hop is execution-scoped, never ambient: a stale value on `process.env` would
  // refuse an unrelated turn's send (D-04 / U-20, same rule as agent-info).
  const executionEnv = getRuntimeExecutionEnv(
    env,
    getRuntimeContext()?.executionSettings,
  );
  const incomingHop = Number(envValue(executionEnv, HOP_ENV) ?? 0);
  const hop = 1 + (Number.isFinite(incomingHop) ? incomingHop : 0);
  if (hop > 1) return errorResult(HOP_ERROR);

  const targetSeed = `${target.agentId}${target.conversationId !== undefined ? `:${target.conversationId}` : ""}`;
  const senderTurnId =
    envValue(env, "HARUYUKI_TURN_ID") ?? envValue(env, "HARUYUKI_RUN_ID");
  const senderConvId = resolveSenderConversationId(env);
  const targetWords = `${target.agentId}${target.conversationId !== undefined ? `, conversation ${target.conversationId}` : ""}`;
  // One key for both channels: whichever one carries the message, a retry with
  // the same turn and text must not arrive twice.
  const clientMessageId = messageIdFor(
    senderAgentId,
    senderTurnId ?? `no-turn:${targetSeed}`,
    text,
  );

  // Channel A first: a target already running in this process must not also get
  // a note, or the same message would arrive twice.
  const delivered = await (deps.deliver ?? deliverAgentMessage)({
    agentId: target.agentId,
    ...(target.conversationId !== undefined
      ? { conversationId: target.conversationId }
      : {}),
    text,
    fromAgentId: senderAgentId,
    clientMessageId,
  });
  if (delivered === "delivered") {
    return {
      content: `${TOOL_NAME}: delivered to ${targetWords}, which is running in this process.\n${IN_PROCESS_NOTE}`,
      status: "success",
      delivered: "queued",
      target,
    };
  }
  if (delivered === "duplicate") {
    return {
      content: `${TOOL_NAME}: this message already reached ${targetWords} in this process; nothing was queued twice.`,
      status: "success",
      delivered: "queued",
      target,
      duplicate: true,
    };
  }
  // A refusal is not a fallback case: the listener knows the address is
  // read-only (a hidden conversation), and the notes queue is agent-scoped, so
  // falling through would put the text into whatever thread that agent runs next.
  if (delivered === "refused") return errorResult(REFUSED_ERROR(targetWords));

  // Channel C: the durable queue the target drains on its next turn.
  const appended = await appendAgentNote({
    toAgentId: target.agentId,
    fromAgentId: senderAgentId,
    ...(senderConvId ? { fromConversationId: senderConvId } : {}),
    hop,
    text,
    clientMessageId,
  });
  if (!appended.ok) return errorResult(appended.error);

  const noteId = appended.note.id;
  const headline = appended.duplicate
    ? `${TOOL_NAME}: this message was already queued as ${noteId} for ${targetWords}; nothing was queued twice.`
    : `${TOOL_NAME}: queued ${noteId} for ${targetWords}.`;
  return {
    content: `${headline}\n${DELAYED_NOTE}`,
    status: "success",
    delivered: "notes",
    target,
    noteId,
    duplicate: appended.duplicate,
  };
}
