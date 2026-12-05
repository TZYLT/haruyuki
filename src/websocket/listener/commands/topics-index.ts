import type { Backend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import {
  compareTopicIndexEntriesNewestFirst,
  queryTopicIndex,
  type TopicIndexEntry,
  type TopicIndexSortKey,
} from "@/backend/local/topic-index";
import type {
  TopicIndexCommand,
  TopicIndexEntryWire,
  TopicIndexResponseMessage,
} from "@/types/topic-protocol";
import { getErrorMessage } from "@/utils/error";

/**
 * `topic_index`: the agent-wide derived topic index over the app-server protocol.
 *
 * The conversation-scoped `topic_list` cannot answer `/topic list --all`: a
 * desktop client holds no conversation id list, and fanning one `topic_list` per
 * conversation is neither atomic nor permission-shaped. The engine already keeps
 * a per-agent index of every marker it wrote (`@/backend/local/topic-index`),
 * and this module is only its read projection — it never re-reads a transcript
 * or decides a block boundary. Blocks are deliberately absent: `listTopicBlocks`
 * needs the conversation's message list, which the agent index does not hold, so
 * a client that wants blocks asks `topic_list` for the one conversation it is
 * showing.
 *
 * ## Permission shape
 *
 * - **Agent scope is the index file.** `queryTopicIndex` reads
 *   `<storageDir>/agents/<agent_id>.topics.json`, so another agent's markers are
 *   not reachable at all. The projection additionally drops an entry whose
 *   recorded `agentId` disagrees with the requested one: a hand-edited or
 *   externally merged file must not turn into a cross-agent answer.
 * - **Hidden conversations are counted, never quoted.** The query runs with
 *   `includeHidden` so the excluded rows can be counted, then every hidden entry
 *   is dropped before projection. No hidden conversation id, title or section is
 *   sent; the response carries only `hidden_conversations` / `hidden_markers`.
 *
 * ## Paging
 *
 * `limit` bounds one page (default 100, maximum 200). The continuation is a
 * keyset: the cursor encodes the last row's `(createdAt, conversationId,
 * topicId)` — the same comparator the index sorts by — and the next page is the
 * rows that sort strictly after it. Unlike an offset, a marker written between
 * two pages cannot duplicate or skip a row: it either sorts before the cursor
 * (the next page does not see it) or after (the next page includes it once).
 *
 * `days` is relative to each request's clock, like the CLI's `--days` filter; a
 * marker exactly at the boundary may therefore age out between two pages. That
 * is the filter's meaning, not a paging defect, and `total` reflects the current
 * request's filters.
 */

export const TOPIC_INDEX_DEFAULT_LIMIT = 100;
export const TOPIC_INDEX_MAX_LIMIT = 200;
/** Upper bound on the keyword filter, so one request cannot walk a huge query. */
export const TOPIC_INDEX_MAX_KEYWORD_CHARS = 500;
/** Upper bound on a continuation token; a longer string is not one we issued. */
export const TOPIC_INDEX_MAX_CURSOR_CHARS = 512;

export const TOPIC_INDEX_LOCAL_BACKEND_REQUIRED_TEXT =
  "not_supported: topic_index requires the local backend";
/** The backend itself could not be constructed, so nothing could be read. */
export const TOPIC_INDEX_UNVERIFIED_TEXT =
  "not_available: the topics backend could not be verified, so no index was read";
export const TOPIC_INDEX_INVALID_LIMIT_TEXT =
  "invalid_argument: limit must be an integer between 1 and 200";
export const TOPIC_INDEX_INVALID_DAYS_TEXT =
  "invalid_argument: days must be a positive finite number";
export const TOPIC_INDEX_INVALID_KEYWORD_TEXT =
  "invalid_argument: keyword is longer than 500 characters";
export const TOPIC_INDEX_INVALID_CURSOR_TEXT =
  "invalid_argument: cursor is not a valid continuation token";

/** The cursor payload version; a shape change bumps it and old tokens refuse. */
const TOPIC_INDEX_CURSOR_VERSION = 1;

export type TopicsIndexResponder = (payload: unknown) => boolean;

/**
 * The refusal shape: every key a success carries is present, with zero/empty
 * values, so a client reads one shape and `success` decides whether the rest
 * means anything.
 */
export function topicIndexFailure(
  command: TopicIndexCommand,
  error: string,
): TopicIndexResponseMessage {
  return {
    type: "topic_index_response",
    request_id: command.request_id,
    success: false,
    agent_id: command.agent_id,
    entries: [],
    total: 0,
    has_more: false,
    next_cursor: null,
    hidden_conversations: 0,
    hidden_markers: 0,
    error,
  };
}

/**
 * One index entry, projected for the wire.
 *
 * `section` is omitted rather than sent as `null`/`""` when the marker has none,
 * the same convention `TopicMarkerWire` uses: absent means "no section was
 * written", which is a different fact from an empty one.
 */
export function toTopicIndexEntryWire(
  entry: TopicIndexEntry,
): TopicIndexEntryWire {
  return {
    conversation_id: entry.conversationId,
    topic_id: entry.topicId,
    title: entry.title,
    created_by: entry.createdBy,
    created_at: entry.createdAt,
    anchor_message_id: entry.anchorMessageId,
    evicted: entry.evicted,
    ...(entry.section === undefined ? {} : { section: entry.section }),
  };
}

/** The keyset of one row, encoded as the opaque continuation token. */
export function encodeTopicIndexCursor(entry: TopicIndexEntry): string {
  const payload = {
    v: TOPIC_INDEX_CURSOR_VERSION,
    createdAt: entry.createdAt,
    conversationId: entry.conversationId,
    topicId: entry.topicId,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode a continuation token, or `null` when it is not one this module wrote.
 *
 * Kept strict: a cursor is a page boundary, and silently restarting from page
 * one on an unreadable token would look like a successful page to the caller.
 */
function decodeTopicIndexCursor(cursor: string): TopicIndexSortKey | null {
  if (cursor.length === 0 || cursor.length > TOPIC_INDEX_MAX_CURSOR_CHARS) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const payload = parsed as Record<string, unknown>;
  if (payload.v !== TOPIC_INDEX_CURSOR_VERSION) return null;
  if (
    typeof payload.createdAt !== "string" ||
    typeof payload.conversationId !== "string" ||
    typeof payload.topicId !== "string"
  ) {
    return null;
  }
  return {
    createdAt: payload.createdAt,
    conversationId: payload.conversationId,
    topicId: payload.topicId,
  };
}

/**
 * `topic_index`: local check → value validation → one index read → split hidden
 * → page → projection.
 *
 * The guard claims the envelope so every invalid value is answered here with a
 * reason (and writes nothing — this command never writes); only the ranges and
 * the cursor are validated, because those are the values this handler would
 * otherwise pass into the index query.
 */
export async function respondTopicIndex(
  command: TopicIndexCommand,
  backend: Backend,
  send: TopicsIndexResponder,
): Promise<void> {
  if (!(backend instanceof LocalBackend)) {
    send(topicIndexFailure(command, TOPIC_INDEX_LOCAL_BACKEND_REQUIRED_TEXT));
    return;
  }

  // Blank is "no filter", matching the CLI: a search for nothing returns
  // everything, and a client that cleared its box should not get an error.
  const keyword = command.keyword === undefined ? "" : command.keyword.trim();
  if (keyword.length > TOPIC_INDEX_MAX_KEYWORD_CHARS) {
    send(topicIndexFailure(command, TOPIC_INDEX_INVALID_KEYWORD_TEXT));
    return;
  }

  if (
    command.days !== undefined &&
    (!Number.isFinite(command.days) || command.days <= 0)
  ) {
    send(topicIndexFailure(command, TOPIC_INDEX_INVALID_DAYS_TEXT));
    return;
  }

  let limit = TOPIC_INDEX_DEFAULT_LIMIT;
  if (command.limit !== undefined) {
    if (
      !Number.isInteger(command.limit) ||
      command.limit < 1 ||
      command.limit > TOPIC_INDEX_MAX_LIMIT
    ) {
      send(topicIndexFailure(command, TOPIC_INDEX_INVALID_LIMIT_TEXT));
      return;
    }
    limit = command.limit;
  }

  let cursor: TopicIndexSortKey | null = null;
  if (command.cursor !== undefined) {
    cursor = decodeTopicIndexCursor(command.cursor);
    if (cursor === null) {
      send(topicIndexFailure(command, TOPIC_INDEX_INVALID_CURSOR_TEXT));
      return;
    }
  }

  const storageDir = backend.getLocalStorageDir();
  if (typeof storageDir !== "string" || storageDir.length === 0) {
    send(topicIndexFailure(command, TOPIC_INDEX_LOCAL_BACKEND_REQUIRED_TEXT));
    return;
  }

  let indexed: TopicIndexEntry[];
  try {
    indexed = queryTopicIndex({
      agentId: command.agent_id,
      storageDir,
      includeHidden: true,
      ...(keyword.length === 0 ? {} : { keyword }),
      ...(command.days === undefined ? {} : { days: command.days }),
    });
  } catch (error) {
    send(topicIndexFailure(command, getErrorMessage(error)));
    return;
  }

  // Defensive agent scope: the file is per agent, but an externally written or
  // hand-merged entry must not become a cross-agent answer.
  const scoped = indexed.filter((entry) => entry.agentId === command.agent_id);
  const hidden = scoped.filter((entry) => entry.hidden);
  const visible = scoped.filter((entry) => !entry.hidden);

  const remaining =
    cursor === null
      ? visible
      : visible.filter(
          (entry) => compareTopicIndexEntriesNewestFirst(entry, cursor) > 0,
        );
  const page = remaining.slice(0, limit);
  const hasMore = remaining.length > page.length;
  const last = page.at(-1);

  send({
    type: "topic_index_response",
    request_id: command.request_id,
    success: true,
    agent_id: command.agent_id,
    entries: page.map(toTopicIndexEntryWire),
    total: visible.length,
    has_more: hasMore,
    next_cursor:
      hasMore && last !== undefined ? encodeTopicIndexCursor(last) : null,
    hidden_conversations: new Set(hidden.map((entry) => entry.conversationId))
      .size,
    hidden_markers: hidden.length,
  } satisfies TopicIndexResponseMessage);
}
