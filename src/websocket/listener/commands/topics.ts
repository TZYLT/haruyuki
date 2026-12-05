import type WebSocket from "ws";
import type { Backend } from "@/backend";
import { getBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import type {
  LocalTopicMarker,
  TopicBlock,
} from "@/backend/local/topic-compaction";
import { validateTopicMarkArgs } from "@/tools/impl/topic-mark";
import type { ConversationListRow } from "@/types/conversation-provenance";
import type {
  TopicBlockWire,
  TopicListCommand,
  TopicListResponseMessage,
  TopicMarkCommand,
  TopicMarkerWire,
  TopicMarkResponseMessage,
} from "@/types/topic-protocol";
import { debugLog } from "@/utils/debug";
import { getErrorMessage } from "@/utils/error";
import {
  HIDDEN_CONVERSATION_READ_ONLY,
  isHiddenConversationAnnotation,
} from "@/websocket/listener/hidden-conversation-guard";
import {
  isTopicIndexCommand,
  isTopicListCommand,
  isTopicMarkCommand,
} from "@/websocket/listener/topic-protocol-inbound";
import {
  respondTopicIndex,
  TOPIC_INDEX_UNVERIFIED_TEXT,
  topicIndexFailure,
} from "./topics-index";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * P-07/P-08 · topic list and topic mark over the app-server protocol (M1).
 *
 * The two commands exist because a desktop client cannot read a transcript the
 * way the TUI does. Both are local-backend only, and both stand in front of one
 * trap: `LocalBackend.listTopics` reaches `LocalStore.listLocalMessages`, which
 * calls `ensureConversation` — so a *read* on an unknown id would create the
 * conversation. Every entry point here therefore runs the existence gate first
 * and never lets an unconfirmed id reach a topic read or write.
 */
export type TopicsProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

/** What a non-local backend answers: the topic store is local-only. */
export const TOPICS_LOCAL_BACKEND_REQUIRED_TEXT =
  "not_supported: topic_list/topic_mark require the local backend";

/** The existence gate refused: the id names no conversation this backend holds. */
export const TOPIC_CONVERSATION_NOT_FOUND_TEXT =
  "not_found: no conversation with that id exists; nothing was read or written";

/**
 * The existence gate could not answer (the backend list failed).
 *
 * Deliberately not `not_found`: the two are different facts, and refusing here
 * is what keeps an unanswerable lookup from becoming a created conversation.
 */
export const TOPIC_CONVERSATION_UNVERIFIED_TEXT =
  "not_available: the conversation could not be verified, so no topic list was produced";

/**
 * The context is empty, so there is no message to anchor a marker to.
 *
 * Not `not_found`: the conversation exists and was verified; it simply holds
 * nothing yet. `markTopic` would happily write a marker whose anchor is null,
 * and a marker pointing at nothing is not a topic boundary.
 */
export const TOPIC_CONTEXT_EMPTY_TEXT =
  "not_available: the conversation has no in-context message to anchor a topic marker to; nothing was written";

/**
 * Upper bound on the list page the existence gate narrows with `summary_search`.
 *
 * The filter is a substring match on the id *and* the summary, returned
 * newest-first, so a full page does not prove absence: an old id is matched by
 * every newer id that contains it (`local-conv-1` inside `local-conv-10`,
 * `local-conv-100`, …) and by any summary that mentions it. The page is large
 * enough that realistic stores resolve in one scan — the store scans every
 * conversation either way, so the page size costs no extra I/O — and a page
 * that is still full without the exact id is `unavailable`, never `missing`.
 */
export const TOPIC_CONVERSATION_LOOKUP_LIMIT = 1000;

type TopicsResponder = (payload: unknown) => boolean;

/**
 * What the existence gate found.
 *
 * A discriminated result rather than a boolean or an exception: `missing` (the
 * id is unknown) and `unavailable` (the backend could not answer) lead to
 * different wire errors, and the write path must be able to refuse both without
 * mistaking either for "found, and therefore writable".
 *
 * A found result carries the agent the backend calls must use and its source.
 * `owner` is the conversation row's own agent, `command` is the verified agent
 * of the implicit `default` conversation, and `unresolved` is the one branch
 * that is deliberately unverified (an agent-free row read without a client
 * agent id; see the gate's docstring).
 */
export type TopicConversationAccess =
  | {
      status: "found";
      hidden: boolean;
      agentId: string | undefined;
      agentIdSource: "owner" | "command" | "unresolved";
    }
  | { status: "missing" }
  | { status: "unavailable"; reason: string };

function listPageItems(page: unknown): ConversationListRow[] {
  if (Array.isArray(page)) return page as ConversationListRow[];
  const candidate = page as {
    getPaginatedItems?: () => ConversationListRow[];
  } | null;
  return typeof candidate?.getPaginatedItems === "function"
    ? candidate.getPaginatedItems()
    : [];
}

/**
 * The one place the read path reads the `hidden` annotation.
 *
 * Kept as its own function so the decision is a named seam rather than an inline
 * field read. The write path must NOT simply reuse this: the annotation alone is
 * fail-open for a caller that intends to write (R13), so `topic_mark` wraps the
 * gate itself and refuses unless the conversation was positively resolved.
 */
export function topicConversationHidden(row: unknown): boolean {
  return isHiddenConversationAnnotation(row);
}

/**
 * The existence gate: one non-creating list, then an exact id match.
 *
 * `listConversations` never creates (unlike `retrieveConversation` on the local
 * backend), which is why it is the lookup here. Cost: the local store answers
 * from its resident records after one directory scan, but it re-reads each
 * resident `conversation.json` to notice external writes, so the price is
 * "one stat+read per conversation, once per command" — acceptable for a command
 * a client issues when a panel opens or refreshes, and the reason the route
 * documents "no high-frequency polling".
 *
 * `"default"` cannot be answered from a listing: `listLocalConversations`
 * filters that id out on purpose (`id !== "default"`), and the conversation is
 * keyed per agent (`default:<agent_id>`). The agent is therefore the only
 * non-creating proof of existence this id has, and it is required before the id
 * goes anywhere else: `listTopics` and `markTopic` reach `ensureConversation`,
 * so an unproven agent — omitted, mistyped, or naming no agent — would make the
 * backend CREATE `conversations/default:<agent>` on a read (R3, §7.3). Only a
 * positive `retrieveAgent` answer is `found`; an agent the store reports absent
 * is `missing`, and a store that cannot answer is `unavailable`. Neither
 * degrades into "therefore writable" (R13).
 *
 * Every other id is paired with its owner: a caller-supplied `agent_id` never
 * overrides the agent the listing reports, so the later backend calls run in
 * the conversation's scope rather than the client's. A named agent that
 * disagrees with the row is `missing` (the same stable not-found text; the
 * owner is not leaked). An agent-free row has no owning agent, but the list
 * carries its execution agent, so naming that id is verified like any other
 * owner and a different id is `missing`; only a record that exposes neither
 * (an older store) keeps the `unavailable` refusal.
 */
export async function resolveTopicConversationAccess(
  backend: Pick<Backend, "listConversations" | "retrieveAgent">,
  conversationId: string,
  agentId?: string,
): Promise<TopicConversationAccess> {
  if (conversationId === "default") {
    return resolveImplicitDefaultAccess(backend, agentId);
  }
  let rows: ConversationListRow[];
  try {
    const page = await backend.listConversations({
      summary_search: conversationId,
      include_hidden: true,
      limit: TOPIC_CONVERSATION_LOOKUP_LIMIT,
    });
    rows = listPageItems(page);
  } catch (error) {
    return { status: "unavailable", reason: getErrorMessage(error) };
  }
  const row = rows.find((candidate) => candidate.id === conversationId);
  if (!row) {
    // A full page cannot distinguish "absent" from "beyond this page". The two
    // are different wire facts, and only the former may say not_found.
    return rows.length >= TOPIC_CONVERSATION_LOOKUP_LIMIT
      ? {
          status: "unavailable",
          reason: "the conversation list page was full before the id was found",
        }
      : { status: "missing" };
  }
  // An agent-free conversation reports `agent_id: null`, but its row also
  // carries the execution agent the backend resolves for it. Prefer that owner:
  // then a client can name the scope it is actually read in, and a different id
  // is refused like any other mismatch. Rows from an older store lack the field,
  // which is why the unverified branch below still exists.
  const ownedAgentId =
    typeof row.agent_id === "string" && row.agent_id.length > 0
      ? row.agent_id
      : typeof row.execution_agent_id === "string" &&
          row.execution_agent_id.length > 0
        ? row.execution_agent_id
        : undefined;
  const hidden = topicConversationHidden(row);
  if (ownedAgentId === undefined) {
    // Neither an owner nor an execution agent: nothing can check a client-named
    // agent against. Trusting it would run the read in a scope nothing
    // verified; refuse it (R13). With no agent id the backend resolves its own
    // execution agent, which is the only unverified branch and is read-only (a
    // mark on this hidden conversation is refused by the hidden gate before
    // this point).
    if (agentId !== undefined) {
      return {
        status: "unavailable",
        reason:
          "an agent-free conversation has no owner to verify the supplied agent_id against",
      };
    }
    return {
      status: "found",
      hidden,
      agentId: undefined,
      agentIdSource: "unresolved",
    };
  }
  if (agentId !== undefined && agentId !== ownedAgentId) {
    // Never let the command override the owner. The refusal does not name the
    // owner: from this caller's point of view the id names no conversation.
    return { status: "missing" };
  }
  return {
    status: "found",
    hidden,
    agentId: ownedAgentId,
    agentIdSource: "owner",
  };
}

/**
 * Resolve the implicit `default` conversation without creating it.
 *
 * `default` is keyed per agent (`default:<agent_id>`) and filtered out of every
 * listing, so the id alone names no conversation. The store creates the key on
 * demand (`ensureConversation`), which both topic commands reach — so the agent
 * has to be proven here, before either one runs. `retrieveAgent` is the
 * non-creating probe: the local backend runs the store with strict agent access,
 * so an unknown id throws instead of materializing an agent.
 */
async function resolveImplicitDefaultAccess(
  backend: Pick<Backend, "retrieveAgent">,
  agentId: string | undefined,
): Promise<TopicConversationAccess> {
  if (!agentId) {
    return {
      status: "unavailable",
      reason: "the implicit default conversation needs an agent_id",
    };
  }
  try {
    await backend.retrieveAgent(agentId);
  } catch (error) {
    // A definitive absence and an unanswerable store are different facts: only
    // the store's own not-found answer may claim the conversation is missing.
    return error instanceof Error && error.name === "LocalBackendNotFoundError"
      ? { status: "missing" }
      : { status: "unavailable", reason: getErrorMessage(error) };
  }
  return { status: "found", hidden: false, agentId, agentIdSource: "command" };
}

/**
 * One marker, projected for the wire (B-06b's contract).
 *
 * Two rules this projection must not break:
 *
 * - `anchor_index` is passed in, never derived here. It is the context position
 *   `listLocalTopics` already resolved against the in-context list
 *   (`LocalTopicMarkerView.anchorIndex`), and this module holds no message list
 *   to recompute it from — a client must never be handed a second opinion about
 *   where a marker sits. `null` is a real answer: the anchor left the context
 *   after a compaction (the `evicted` equivalent the topic index reports), or
 *   the marker was written into an empty context. It is carried as `null`, not
 *   dropped and not replaced by a sentinel such as `-1` or `0`.
 * - `summary` is F-04's per-topic section. A marker without one omits the key
 *   entirely rather than sending `null` or `""`: absent means "no section was
 *   written", which is not the same fact as an empty section.
 *
 * Every other field is copied verbatim; absent internal values are never
 * invented on the way out.
 */
export function toTopicMarkerWire(
  marker: LocalTopicMarker,
  anchorIndex: number | null,
): TopicMarkerWire {
  return {
    id: marker.id,
    title: marker.title,
    created_by: marker.createdBy,
    anchor_message_id: marker.anchorMessageId,
    anchor_index: anchorIndex,
    created_at: marker.createdAt,
    ...(marker.summary === undefined ? {} : { summary: marker.summary }),
  };
}

/**
 * One block, projected for the wire (B-06b's contract).
 *
 * The cut points are `listTopicBlocks`' decision — boundary rewinds, clamped
 * markers and absorbed titles were settled there. This function renames and
 * copies; it never recomputes a boundary or an index, because a second
 * derivation would be a second answer to the same question.
 *
 * The two id fields mean different things and are deliberately not merged:
 * `boundary_message_id` is the block's first message (where the block starts),
 * while `anchor_message_id` is the message the marker that *ended* the block was
 * written against (a display-time position, no older than the next boundary).
 * Both name real transcript messages. The trailing open block has no ending
 * marker, so its `anchor_message_id`/`marker_id`/`created_by` are `null` and
 * `tagged_at` is omitted — the key list stays additive, never a fabricated
 * value.
 *
 * `absorbed_titles` is copied so a client mutating its response cannot edit the
 * backend's block.
 */
export function toTopicBlockWire(block: TopicBlock): TopicBlockWire {
  return {
    index: block.index,
    title: block.title,
    marker_id: block.markerId,
    created_by: block.createdBy,
    ...(block.summary === undefined ? {} : { summary: block.summary }),
    ...(block.compaction === true ? { compaction: true } : {}),
    anchor_message_id: block.anchorMessageId,
    ...(block.taggedAt === undefined ? {} : { tagged_at: block.taggedAt }),
    absorbed_titles: [...block.absorbedTitles],
    boundary_message_id: block.boundaryMessageId,
    start_index: block.startIndex,
    end_index: block.endIndex,
    rewind_turns: block.rewindTurns,
    start_marker_anchor_message_id: block.startMarkerAnchorMessageId,
    message_count: block.messageCount,
    tokens: block.tokens,
    starts_at: block.startsAt,
    sparse: block.sparse,
  };
}

/** The refusal shape; every field a success carries is still present. */
function failure(
  command: TopicListCommand,
  error: string,
): TopicListResponseMessage {
  return {
    type: "topic_list_response",
    request_id: command.request_id,
    success: false,
    conversation_id: command.conversation_id,
    markers: [],
    blocks: [],
    context_message_count: 0,
    error,
  };
}

/**
 * `topic_list`: local check → existence gate → hidden is read-only, not refused
 * → `listTopics` → projection.
 *
 * A hidden conversation is *readable*: the protocol's read/write split lets a
 * client list a reflection or dream session's topics; only `topic_mark` refuses
 * one. The gate therefore records `hidden` and never rejects on it here.
 *
 * Compaction-only derived values (`retention_cap_tokens`, `suggested_block_index`,
 * `context_window`) are intentionally not forwarded: they are picker inputs, and
 * sending them would pin the compaction plan into a list response.
 */
export async function respondTopicList(
  command: TopicListCommand,
  backend: Backend,
  send: TopicsResponder,
): Promise<void> {
  if (!(backend instanceof LocalBackend)) {
    send(failure(command, TOPICS_LOCAL_BACKEND_REQUIRED_TEXT));
    return;
  }
  const access = await resolveTopicConversationAccess(
    backend,
    command.conversation_id,
    command.agent_id,
  );
  if (access.status === "missing") {
    send(failure(command, TOPIC_CONVERSATION_NOT_FOUND_TEXT));
    return;
  }
  if (access.status === "unavailable") {
    debugLog(
      "Listen",
      "topic_list conversation could not be verified",
      access.reason,
    );
    send(failure(command, TOPIC_CONVERSATION_UNVERIFIED_TEXT));
    return;
  }
  try {
    const list = backend.listTopics(command.conversation_id, access.agentId);
    const markers = list.markers.map((view) =>
      toTopicMarkerWire(view.marker, view.anchorIndex),
    );
    send({
      type: "topic_list_response",
      request_id: command.request_id,
      success: true,
      conversation_id: command.conversation_id,
      markers,
      blocks: list.blocks.map(toTopicBlockWire),
      context_message_count: list.contextMessageCount,
    } satisfies TopicListResponseMessage);
  } catch (error) {
    send(failure(command, getErrorMessage(error)));
  }
}

/** The write path's refusal shape; mirrors the success keys so a client reads one shape. */
function markFailure(
  command: TopicMarkCommand,
  error: string,
): TopicMarkResponseMessage {
  return {
    type: "topic_mark_response",
    request_id: command.request_id,
    success: false,
    conversation_id: command.conversation_id,
    marker_id: null,
    anchor_message_id: null,
    context_message_count: 0,
    turns_since_previous: null,
    error,
  };
}

/**
 * `topic_mark`: local check -> existence gate -> hidden is a refusal ->
 * argument validation -> empty-context gate -> `markTopic`.
 *
 * The existence gate and the hidden decision are one lookup, which is the whole
 * reason this path is safe: `resolveTopicConversationAccess` answers "does this
 * id exist" and "is it hidden" from the same non-creating `listConversations`
 * call and reports three outcomes separately. Only `status === "found"` reaches
 * the write, and `hidden: true` refuses with `HIDDEN_CONVERSATION_READ_ONLY` -
 * the same text `runtime_start` and `input` use, because it is the same rule.
 *
 * R13, fail-closed. The shared `isHiddenConversation` guard treats a failed
 * lookup as "not hidden", which is right for a read and wrong for a write: it
 * would let one write through a hidden conversation whenever the backend
 * hiccuped. This path never calls it. The gate's own `unavailable` status (the
 * list call threw) is a refusal, and so is `missing`; "we could not confirm"
 * never degrades into "therefore writable".
 *
 * The marker is written with `createdBy: "user"` because the caller is a person
 * on a client, not the model - the same split `/topic` and `TopicMark` make.
 * Two consequences follow, both deliberate:
 *
 * - No frequency gate. `topicMarkerRejectTurns` / `topicMarkerWarnTurns` exist
 *   to stop the model marking every turn; a person marking a topic is
 *   deliberate, so this path reports `turns_since_previous` and never enforces
 *   it. The numbers come from `topicMarkerState`, the same read the tool uses.
 * - The same anchor twice is allowed (D6). `TopicMark` refuses a marker anchored
 *   where the previous one already is, because the model repeating itself adds
 *   nothing. A person re-marking the same point is an explicit decision - they
 *   may be correcting a title - so this path does not reuse that rule. It is an
 *   omission by ruling, not by oversight: do not "fix" it by copying the tool's
 *   same-anchor branch here.
 *
 * No `blocks` are returned: a marker moves block boundaries, and a write is the
 * wrong place to also decide them. The client re-issues `topic_list`, which is
 * the one function that decides blocks.
 */
export async function respondTopicMark(
  command: TopicMarkCommand,
  backend: Backend,
  send: TopicsResponder,
): Promise<void> {
  if (!(backend instanceof LocalBackend)) {
    send(markFailure(command, TOPICS_LOCAL_BACKEND_REQUIRED_TEXT));
    return;
  }

  const access = await resolveTopicConversationAccess(
    backend,
    command.conversation_id,
    command.agent_id,
  );
  // `missing` and `unavailable` are different facts with different texts, but
  // both stop here: neither may reach `markTopic`.
  if (access.status === "missing") {
    send(markFailure(command, TOPIC_CONVERSATION_NOT_FOUND_TEXT));
    return;
  }
  if (access.status === "unavailable") {
    debugLog(
      "Listen",
      "topic_mark conversation could not be verified",
      access.reason,
    );
    send(markFailure(command, TOPIC_CONVERSATION_UNVERIFIED_TEXT));
    return;
  }
  if (access.hidden) {
    send(markFailure(command, HIDDEN_CONVERSATION_READ_ONLY));
    return;
  }

  // The tool's validator, not a copy: a client-written marker and a
  // model-written one must obey one rule for title length, section length and
  // whitespace collapsing.
  const validated = validateTopicMarkArgs({
    title: command.title,
    summary: command.summary,
  });
  if (!validated.ok) {
    send(markFailure(command, validated.content));
    return;
  }

  try {
    const state = backend.topicMarkerState(
      command.conversation_id,
      access.agentId,
    );
    if (state.contextMessageCount === 0) {
      send(markFailure(command, TOPIC_CONTEXT_EMPTY_TEXT));
      return;
    }

    const written = backend.markTopic({
      conversationId: command.conversation_id,
      ...(access.agentId === undefined ? {} : { agentId: access.agentId }),
      title: validated.title,
      ...(validated.summary === undefined
        ? {}
        : { summary: validated.summary }),
      createdBy: "user",
    });
    send({
      type: "topic_mark_response",
      request_id: command.request_id,
      success: true,
      conversation_id: command.conversation_id,
      marker_id: written.marker.id,
      anchor_message_id: written.marker.anchorMessageId,
      context_message_count: written.contextMessageCount,
      // The first marker has no predecessor: null reports that instead of 0,
      // which would mean "the previous marker is in this very turn".
      turns_since_previous:
        state.markers.length === 0 ? null : written.turnsSincePrevious,
    } satisfies TopicMarkResponseMessage);
  } catch (error) {
    send(markFailure(command, getErrorMessage(error)));
  }
}
/**
 * Family dispatcher.
 *
 * One family, two commands, one module: `topic_list` reads and `topic_mark`
 * writes, and both must run the same existence gate. Keeping them in one
 * dispatcher is what stops the write path from growing a slightly different
 * copy of the gate later.
 *
 * Wiring into `message-router.ts` is B-08's job.
 */
export function handleTopicsProtocolCommand(
  parsed: unknown,
  context: TopicsProtocolCommandContext,
): boolean {
  const { socket, safeSocketSend, runDetachedListenerTask } = context;
  if (
    !isTopicListCommand(parsed) &&
    !isTopicMarkCommand(parsed) &&
    !isTopicIndexCommand(parsed)
  ) {
    return false;
  }

  const command = parsed;
  runDetachedListenerTask("topics_protocol_command", async () => {
    const send: TopicsResponder = (payload) =>
      safeSocketSend(
        socket,
        payload,
        "listener_topics_send_failed",
        "listener_topics_protocol",
      );
    // A backend that cannot be constructed would otherwise leave the detached
    // task throwing before any responder ran, and the client would only see a
    // timeout. Answer with the same "could not be verified" fact as an
    // unanswerable gate; the throw still reaches the listener error tracker.
    let backend: ReturnType<typeof getBackend>;
    try {
      backend = getBackend();
    } catch {
      if (isTopicIndexCommand(command)) {
        send(topicIndexFailure(command, TOPIC_INDEX_UNVERIFIED_TEXT));
      } else {
        send(
          isTopicListCommand(command)
            ? failure(command, TOPIC_CONVERSATION_UNVERIFIED_TEXT)
            : markFailure(command, TOPIC_CONVERSATION_UNVERIFIED_TEXT),
        );
      }
      return;
    }
    if (isTopicIndexCommand(command)) {
      await respondTopicIndex(command, backend, send);
      return;
    }
    if (isTopicListCommand(command)) {
      await respondTopicList(command, backend, send);
      return;
    }
    await respondTopicMark(command, backend, send);
  });
  return true;
}
