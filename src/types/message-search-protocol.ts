import type { MessageSearchResponse } from "@letta-ai/letta-client/resources/messages";

/**
 * P-10 · `message_search` over the app-server protocol (0.7.0 batch).
 *
 * The capability already exists in two places — `searchMessagesForBackend`
 * (`src/backend/message-search.ts`) and the local transcript search behind it —
 * and is reachable from the terminal (`haruyuki messages search`) but not from
 * `src/websocket`. This family is the missing wire, nothing more: the handler
 * calls the existing function and sends its result unchanged.
 *
 * Four shapes are deliberately **not** the ones the downstream proposal asked
 * for, because each of the four would make the command unusable or unsafe:
 *
 * 1. **`search_mode` defaults to `fts`, never `hybrid`.** The local backend
 *    refuses `vector` and `hybrid` outright
 *    (`transcript-search.ts` throws for both), and this fork is local-only, so a
 *    `hybrid` default would make the first search of every session fail. The
 *    terminal has always chosen `localModelCatalog ? "fts" : "hybrid"`
 *    (`src/cli/subcommands/messages.ts`), and `fts` is the local answer.
 * 2. **The response is the existing `MessageSearchResponse` array.** That is
 *    what `@letta-ai/letta-client` declares (`resources/messages.d.ts`) and what
 *    the backend returns: whole messages, with `message_id` / `created_at` /
 *    `agent_id` / `conversation_id` added by `toSearchResult`. There is no
 *    `snippet`, no `score`, no `ts`, no `has_more` — `score` is an internal BM25
 *    quantity that is not comparable across search modes, and snippet truncation
 *    is a separate concern (`recall-snippets.ts`).
 * 3. **`start_date` / `end_date` only.** `before` / `after` do not exist
 *    anywhere in the search stack.
 * 4. **Cross-agent search is explicit.** The existing scan walks *every*
 *    conversation directory when no `agent_id` is supplied
 *    (`collectConversationMessages` filters only when the id is present), so the
 *    protocol must never let a request reach it unscoped. {@link
 *    MessageSearchCommand} therefore carries the caller's `runtime` (the
 *    family-consistent scope) and an `all_agents` opt-in; the handler refuses a
 *    request that has neither. See `commands/message-search.ts`.
 *
 * The command is read-only: it touches no disk except the transcript files the
 * existing search already reads, and it never creates a conversation. Hidden
 * conversations are skipped because `include_hidden` is not on the wire — the
 * same default the terminal has.
 */

/** The search modes the existing stack understands, in its own vocabulary. */
export type MessageSearchMode = "fts" | "vector" | "hybrid";

/**
 * Every wire-legal mode.
 *
 * `vector` and `hybrid` are listed even though the only backend this fork ships
 * refuses them: the guard's job is to reject *malformed* modes, and the refusal
 * of a well-formed but unsupported mode belongs to the backend that owns that
 * judgement (it names the mode and says `Use "fts"`).
 */
export const MESSAGE_SEARCH_MODES: readonly MessageSearchMode[] = [
  "fts",
  "vector",
  "hybrid",
];

/**
 * The mode a request that omits `search_mode` is run with.
 *
 * `fts` on purpose — see the module docstring. Declared here, next to the mode
 * union, so the default and the vocabulary cannot drift.
 */
export const MESSAGE_SEARCH_DEFAULT_MODE: MessageSearchMode = "fts";

/**
 * The caller's runtime scope, as this command reads it.
 *
 * Deliberately not `AgentRuntimeScope` (`src/types/runtime-scope.ts`): that type
 * requires a non-empty `agent_id` and a `conversation_id`, while this command
 * has to accept a frame whose agent is absent. The reason is the security guard
 * — a missing agent must produce a **machine-readable refusal**, and a frame the
 * shape guard rejects instead is dropped by `parseServerMessage` with no
 * response at all. A real `AgentRuntimeScope` is structurally assignable to this
 * shape, so a client that already holds one sends it unchanged.
 *
 * `conversation_id` is accepted for family consistency but not required: a
 * search is not conversation-scoped, and the global (`all_agents`) caller may
 * not be inside one.
 */
export interface MessageSearchRuntimeScope {
  /** The calling agent; absent or empty means "unscoped", which the handler refuses. */
  agent_id?: string | null;
  conversation_id?: string;
  acting_user_id?: string;
}

/**
 * One search request.
 *
 * `agent_id` is **not** a top-level field: the caller's identity comes from the
 * runtime scope, so a client cannot quietly widen the search by naming another
 * agent. `all_agents: true` is the one explicit widening, and it wins even when
 * `runtime.agent_id` is set (the request says what it wants; the scope is not a
 * second, competing instruction). `conversation_id` narrows to one conversation
 * and is the only narrowing that is also a search filter.
 */
export interface MessageSearchCommand {
  type: "message_search";
  request_id: string;
  runtime: MessageSearchRuntimeScope;
  /** Free-text query; empty is legal and answers `[]` (the backend's own rule). */
  query: string;
  /** Omitted means {@link MESSAGE_SEARCH_DEFAULT_MODE} (`fts`), never `hybrid`. */
  search_mode?: MessageSearchMode;
  /** Maximum results; omitted means the backend's own default (100). */
  limit?: number;
  /** Narrow to one conversation. A filter, not a scope. */
  conversation_id?: string;
  /** Inclusive ISO bounds, compared against each message's own date. */
  start_date?: string;
  end_date?: string;
  /** Search every agent's conversations. The only way to reach an unscoped scan. */
  all_agents?: boolean;
}

/**
 * The search result, or a refusal.
 *
 * `results` is the existing `MessageSearchResponse` array, sent untouched:
 * whatever the backend returns is what a client sees, so a client's rendering
 * cannot drift from the terminal's. It is always present — `[]` on a refusal —
 * so a client branches on emptiness, not on field presence.
 */
export interface MessageSearchResponseMessage {
  type: "message_search_response";
  request_id: string;
  success: boolean;
  /** Whole messages; see the module docstring for why there is no projection. */
  results: MessageSearchResponse;
  error?: string;
}

/** The one command this family carries, named for the shared dispatch vocabulary. */
export type MessageSearchProtocolCommand = MessageSearchCommand;

/**
 * The array shape both sides of the wire use.
 *
 * Aliased rather than re-declared so the handler and a client name the same
 * type as the SDK's own declaration.
 */
export type MessageSearchResults = MessageSearchResponse;

export type MessageSearchProtocolResponseMessage = MessageSearchResponseMessage;
