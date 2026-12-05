/**
 * P-07 · topic listing/marking over the app-server protocol.
 *
 * A topic marker is conversation metadata: `topic_list` reads it and
 * `topic_mark` appends one. Both exist because the TUI reads the transcript
 * directly while a desktop client cannot, so the two need one wire shape that
 * agrees with `LocalBackend.listTopics`.
 *
 * Every field is snake_case on the wire. The wire `created_by` union is spelled
 * out rather than imported from the backend's `LocalTopicCreatedBy`: this module
 * is part of the contract downstream clients compile against, so it must not
 * depend on a backend-local type.
 */

/** Who wrote a marker. Mirrors the transcript row's `createdBy`. */
export type TopicCreatedByWire = "agent" | "user" | "summarizer";

/**
 * One marker, projected for a client.
 *
 * `anchor_index` is the marker's *context position*: its index in the in-context
 * message list, or `null` once compaction moved the anchor out of the context
 * (a `/topics --all` row). `anchor_message_id` is the id of the message the
 * marker was written against, and it is a different thing from
 * `TopicBlockWire.boundary_message_id` — the marker names where a topic *ended*
 * being written; the block boundary is the first message the topic *starts* at.
 */
export interface TopicMarkerWire {
  id: string;
  title: string;
  created_by: TopicCreatedByWire;
  /** `null` for a marker written into an empty context (nothing to anchor to). */
  anchor_message_id: string | null;
  /** Index into the in-context list; `null` when the anchor is no longer held. */
  anchor_index: number | null;
  /** When the marker was written, not when its content starts. */
  created_at: string;
  /** F-04's per-topic section, when the marker carries one. */
  summary?: string;
}

/**
 * One topic block: the region between two effective boundaries.
 *
 * Boundaries are decided by `listTopicBlocks` (rewind turns, clamped markers,
 * absorbed titles). The wire only carries them, so a client never recomputes a
 * cut point the backend already decided.
 */
export interface TopicBlockWire {
  /** 1-based, oldest to newest. */
  index: number;
  /** The topic the block belongs to; `null` for the trailing open topic. */
  title: string | null;
  marker_id: string | null;
  created_by: TopicCreatedByWire | null;
  summary?: string;
  /** The block starts at a compaction summary rather than written messages. */
  compaction?: true;
  /** Anchor of the marker that *ended* the block (display only). */
  anchor_message_id: string | null;
  /** When that marker was written; absent on the trailing block. */
  tagged_at?: string;
  /** Titles of markers whose boundary clamped onto this block. */
  absorbed_titles: string[];
  /** First message of the block — the effective boundary that starts it. */
  boundary_message_id: string;
  start_index: number;
  end_index: number;
  rewind_turns: number;
  start_marker_anchor_message_id: string | null;
  message_count: number;
  tokens: number;
  starts_at: string;
  sparse: boolean;
}

/**
 * Read the topic list of one conversation.
 *
 * `agent_id` narrows the owning-agent resolution and is omitted by callers that
 * let the backend resolve it from the conversation. The implicit `default`
 * conversation is the exception: that id is keyed per agent
 * (`default:<agent_id>`), never listed, and reading it materializes the key, so
 * `agent_id` is required in effect there — a request without one is refused
 * with `not_available` rather than resolved to another agent's conversation.
 */
export interface TopicListCommand {
  type: "topic_list";
  request_id: string;
  conversation_id: string;
  agent_id?: string;
}

/**
 * The list, or a refusal.
 *
 * `markers` and `blocks` are always present so a client never has to guess
 * whether an empty array means "none" or "not sent"; a refusal carries empty
 * arrays plus `error`. Compaction-only derived values (`retention_cap_tokens`,
 * `suggested_block_index`, the context window) are deliberately absent: they are
 * the picker's inputs, not the topic list's.
 */
export interface TopicListResponseMessage {
  type: "topic_list_response";
  request_id: string;
  success: boolean;
  conversation_id: string;
  /** Every marker in the transcript, oldest first. */
  markers: TopicMarkerWire[];
  /** Blocks cut at each marker's effective boundary, oldest first. */
  blocks: TopicBlockWire[];
  /** Size of the current context, the list `blocks` index into. */
  context_message_count: number;
  error?: string;
}

/**
 * One marker as the per-agent derived index holds it.
 *
 * The agent-wide list is a different question from a conversation's list: it
 * does not need block boundaries (`listTopicBlocks` needs a transcript read per
 * conversation) and it must not quote a hidden conversation. So the entry is the
 * index's own shape — marker identity, where it sits, and whether its anchor
 * survived compaction — plus the conversation it belongs to.
 */
export interface TopicIndexEntryWire {
  /** The conversation this marker was written in. */
  conversation_id: string;
  /** The marker record's append-only id. */
  topic_id: string;
  title: string;
  created_by: TopicCreatedByWire;
  /** When the marker was written, not when its content starts. */
  created_at: string;
  /** `null` for a marker written into an empty context. */
  anchor_message_id: string | null;
  /** The anchor is no longer in that conversation's context (compaction). */
  evicted: boolean;
  /** F-04's per-topic section, when the marker carries one. */
  section?: string;
}

/**
 * Read one agent's derived topic index (`/topic list --all`).
 *
 * This is the agent-wide read the conversation-scoped `topic_list` cannot answer:
 * the engine already maintains a per-agent index of every marker it wrote, and
 * this command exposes that index instead of making a client fan out one
 * `topic_list` per conversation.
 *
 * ## Scope and permission
 *
 * `agent_id` selects the index file; it is the one identity this command has, so
 * there is no conversation scope to disagree with it. Another agent's markers are
 * never in the answer. Hidden conversations are excluded and only their counts
 * are reported (`hidden_conversations`, `hidden_markers`) — no title, section or
 * id of a hidden conversation reaches the response.
 *
 * ## Paging
 *
 * `limit` bounds one page (default 100, maximum 200) and `cursor` is the opaque
 * `next_cursor` of the previous page. The cursor is a keyset (created-at, then
 * conversation id, then marker id), not an offset, so a marker written between
 * two pages neither duplicates nor skips a row. `total` is the number of
 * matching non-hidden markers and is the same on every page.
 */
export interface TopicIndexCommand {
  type: "topic_index";
  request_id: string;
  /** The agent whose index is read. */
  agent_id: string;
  /**
   * Filter on title and section, matched with the same tokenizer the search
   * command uses. Omitted or blank means no filter.
   */
  keyword?: string;
  /** Only markers created within this many days. Omitted means no age filter. */
  days?: number;
  /** Page size; default 100, maximum 200. */
  limit?: number;
  /** Opaque continuation token; absent reads the first page. */
  cursor?: string;
}

/**
 * The page, or a refusal.
 *
 * Every key is present in both cases so a client reads one shape: a refusal
 * carries empty `entries`, zero counts and `error`.
 */
export interface TopicIndexResponseMessage {
  type: "topic_index_response";
  request_id: string;
  success: boolean;
  agent_id: string;
  /** The page, newest first. */
  entries: TopicIndexEntryWire[];
  /** Matching non-hidden markers before paging; identical on every page. */
  total: number;
  /** Another page exists after `next_cursor`. */
  has_more: boolean;
  /** Continuation for the next page; `null` on the last page. */
  next_cursor: string | null;
  /** Hidden conversations whose markers matched the filters; never listed. */
  hidden_conversations: number;
  /** Markers in those hidden conversations; counted, never quoted. */
  hidden_markers: number;
  error?: string;
}

/**
 * Append a topic marker to one conversation (P-08).
 *
 * `title` and `summary` travel in the shape `TopicMark` already validates, and
 * the handler runs them through the tool's own `validateTopicMarkArgs` rather
 * than a second copy: a marker a client writes and one the model writes must
 * obey one rule (60-character title, 600-character section, whitespace
 * collapsed).
 *
 * The command only writes. A client that wants the blocks asks for
 * `topic_list` again, so neither command hides a read inside a write.
 *
 * `agent_id` follows the same rule as `topic_list`: it is optional for a listed
 * conversation and required in effect for the implicit `default` one, because
 * that id alone names no conversation and is created on the first touch.
 */
export interface TopicMarkCommand {
  type: "topic_mark";
  request_id: string;
  conversation_id: string;
  agent_id?: string;
  title: string;
  summary?: string;
}

/**
 * The receipt, or a refusal.
 *
 * Every key is present in both cases, like `TopicListResponseMessage`: a client
 * reads one shape and `success` decides whether the ids mean anything. A refusal
 * carries `null` ids rather than invented ones — nothing was written, so there
 * is no marker to name.
 *
 * `turns_since_previous` is `null` for the first marker in a conversation (there
 * is no previous one) and a count otherwise, the convention `/topic`'s receipt
 * already uses. It is reported, not enforced: a person marking a topic is
 * deliberate, so the frequency limits that bind the agent-side tool do not bind
 * this path. `context_message_count` is the size of the context the marker was
 * anchored to, and `anchor_message_id` the message it points at.
 */
export interface TopicMarkResponseMessage {
  type: "topic_mark_response";
  request_id: string;
  success: boolean;
  conversation_id: string;
  marker_id: string | null;
  anchor_message_id: string | null;
  context_message_count: number;
  turns_since_previous: number | null;
  error?: string;
}
