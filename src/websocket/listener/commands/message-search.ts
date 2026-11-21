import type WebSocket from "ws";
import type { LocalTranscriptSearchBody } from "@/backend/local/transcript-search";
import { searchMessagesForBackend } from "@/backend/message-search";
import {
  MESSAGE_SEARCH_DEFAULT_MODE,
  type MessageSearchCommand,
  type MessageSearchResponseMessage,
  type MessageSearchResults,
} from "@/types/message-search-protocol";
import { getErrorMessage } from "@/utils/error";
import { isMessageSearchCommand } from "@/websocket/listener/message-search-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * P-10 · `message_search` handler.
 *
 * Thin by design. The search itself already exists, is tested and owns its own
 * rules (mode support, ranking, date bounds, echo demotion), so this module only
 * does the three things the wire adds:
 *
 * 1. **Scope the request** — the one new behaviour. The existing scan walks every
 *    conversation directory when it is given no `agent_id`
 *    (`collectConversationMessages` filters only when the id is present), so an
 *    unscoped call would search *every* agent's transcripts. The terminal avoids
 *    that by refusing to run without a scope; a protocol command has a client on
 *    the other end, so it must answer with the refusal instead of dropping the
 *    frame. See {@link resolveMessageSearchScope}.
 * 2. **Default the mode to `fts`** — `hybrid`/`vector` are refused by the local
 *    backend, which is the only backend this fork has, so the default has to be
 *    the mode that works.
 * 3. **Send the result unchanged** — the response array is the backend's own
 *    `MessageSearchResponse`; nothing is projected, trimmed or re-scored here.
 *
 * Read-only: no writes, no conversation created (the search reads transcript
 * files directly, and an unknown `conversation_id` simply matches nothing).
 */

export type MessageSearchProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

/**
 * What the handler runs. `searchMessagesForBackend` in production; a test can
 * substitute one that records the body it was handed or a real local backend
 * over a temp storage directory.
 */
export type MessageSearchRunner = (
  body: LocalTranscriptSearchBody,
) => Promise<MessageSearchResults>;

/** A request that names neither an agent nor `all_agents` was refused. */
export const MESSAGE_SEARCH_SCOPE_REQUIRED_TEXT =
  "invalid_scope: message_search requires runtime.agent_id, or all_agents: true to search every agent";

type MessageSearchSend = (payload: unknown) => boolean;

function createMessageSearchSend(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): MessageSearchSend {
  return (payload) =>
    safeSocketSend(
      socket,
      payload,
      "listener_message_search_send_failed",
      "listener_message_search_protocol",
    );
}

/**
 * The scope a request is allowed to search, or a refusal.
 *
 * Three cases, in the order the ruling states them:
 *
 * - `all_agents: true` → no `agent_id` is passed down, which is exactly what
 *   "every agent" means to the existing scan. It wins over a present
 *   `runtime.agent_id`: the request asked for the wider search explicitly, and
 *   silently narrowing it instead would make `all_agents` a no-op.
 * - Otherwise `runtime.agent_id` → passed down as `agent_id`.
 * - Neither → `{ ok: false }`. This branch is the **only** thing standing
 *   between a malformed client and a full-store scan, so it must never be
 *   relaxed into "no agent means all agents".
 *
 * An agent id that is present but blank is treated as absent, not as a valid
 * id: the transcript scan compares it for equality, so a blank id would match
 * nothing and report an empty result as if the store held no match — a silent
 * wrong answer instead of the refusal this branch gives.
 */
export function resolveMessageSearchScope(
  command: Pick<MessageSearchCommand, "runtime" | "all_agents">,
):
  | { ok: true; agentId: string | undefined; allAgents: boolean }
  | { ok: false } {
  if (command.all_agents === true) {
    return { ok: true, agentId: undefined, allAgents: true };
  }
  const raw = command.runtime.agent_id;
  const agentId = typeof raw === "string" ? raw.trim() : "";
  if (agentId.length === 0) return { ok: false };
  return { ok: true, agentId, allAgents: false };
}

/**
 * The body handed to the existing search function.
 *
 * Field-for-field the backend's own vocabulary — `query` / `search_mode` /
 * `limit` / `agent_id` / `conversation_id` / `start_date` / `end_date`. There is
 * no `before`/`after` (the stack has no such bounds) and no `include_hidden`:
 * hidden conversations stay out of a protocol search exactly as they stay out of
 * the terminal's.
 */
export function buildMessageSearchBody(
  command: MessageSearchCommand,
  agentId: string | undefined,
): LocalTranscriptSearchBody {
  return {
    query: command.query,
    search_mode: command.search_mode ?? MESSAGE_SEARCH_DEFAULT_MODE,
    // Omitted rather than defaulted here: `limit` has a backend default (100),
    // and a second default on the wire is a number that can drift from it.
    ...(command.limit === undefined ? {} : { limit: command.limit }),
    ...(agentId === undefined ? {} : { agent_id: agentId }),
    ...(command.conversation_id === undefined
      ? {}
      : { conversation_id: command.conversation_id }),
    ...(command.start_date === undefined
      ? {}
      : { start_date: command.start_date }),
    ...(command.end_date === undefined ? {} : { end_date: command.end_date }),
  };
}

/**
 * Run one search and answer it.
 *
 * Every failure — the scope refusal, the backend's unsupported-mode throw, a
 * damaged transcript — becomes `success: false` with the reason in `error` and
 * `results: []`. No exception escapes: this runs inside
 * `runDetachedListenerTask`, where a rejected promise has no caller to catch it.
 */
export async function handleMessageSearchRequest(
  command: MessageSearchCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  search: MessageSearchRunner = searchMessagesForBackend,
): Promise<void> {
  const send = createMessageSearchSend(socket, safeSocketSend);
  const scope = resolveMessageSearchScope(command);
  if (!scope.ok) {
    send({
      type: "message_search_response",
      request_id: command.request_id,
      success: false,
      results: [],
      error: MESSAGE_SEARCH_SCOPE_REQUIRED_TEXT,
    } satisfies MessageSearchResponseMessage);
    return;
  }

  try {
    const results = await search(
      buildMessageSearchBody(command, scope.agentId),
    );
    const response: MessageSearchResponseMessage = {
      type: "message_search_response",
      request_id: command.request_id,
      success: true,
      // Sent as returned. The backend already decides ranking, ordering and the
      // per-message `message_id`/`created_at`/`agent_id`/`conversation_id`
      // additions; a projection here would be a second, drifting definition.
      results,
    };
    send(response);
  } catch (error) {
    const response: MessageSearchResponseMessage = {
      type: "message_search_response",
      request_id: command.request_id,
      success: false,
      results: [],
      // The backend's own text. It is the owner of which modes are supported
      // (`Use "fts"`), and re-wording it here would be a second copy of that
      // rule going stale in a different file.
      error: getErrorMessage(error),
    };
    send(response);
  }
}

/**
 * Dispatch entry point, shaped like every other family's (`handleUsageProtocolCommand`).
 *
 * Synchronous and boolean on purpose: the listener's dispatch chain is a series
 * of "did anyone claim this frame?" checks, so the claim has to be decided
 * without awaiting. The search itself is detached — a slow store scan must not
 * hold up the socket's read loop — which is why the async body above owns its
 * own error handling.
 */
export function handleMessageSearchCommand(
  parsed: unknown,
  context: MessageSearchProtocolCommandContext,
): boolean {
  if (!isMessageSearchCommand(parsed)) return false;
  const command = parsed;
  const { socket, safeSocketSend, runDetachedListenerTask } = context;

  runDetachedListenerTask("message_search_command", async () => {
    await handleMessageSearchRequest(command, socket, safeSocketSend);
  });
  return true;
}
