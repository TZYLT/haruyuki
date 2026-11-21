/**
 * Contract coverage for the P-10 `message_search` family.
 *
 * The handler and guard own behaviour; this file pins the *wire*: the mode
 * vocabulary and its local-first default, and the response reuse of the
 * existing `MessageSearchResponse` array. The last matter is the reason this
 * file exists: the downstream proposal described a projection (`snippet`,
 * `score`, `ts`, `has_more`) that the search stack has never produced, and a
 * later edit that "helpfully" adds one would break the terminal's and a
 * client's agreement about what a result is.
 */
import { describe, expect, test } from "bun:test";
import type { MessageSearchResponse } from "@letta-ai/letta-client/resources/messages";
import {
  MESSAGE_SEARCH_DEFAULT_MODE,
  MESSAGE_SEARCH_MODES,
  type MessageSearchCommand,
  type MessageSearchProtocolCommand,
  type MessageSearchProtocolResponseMessage,
  type MessageSearchResponseMessage,
} from "@/types/message-search-protocol";

const runtime = { agent_id: "agent-1", conversation_id: "conv-1" };

describe("message_search mode vocabulary", () => {
  test("the default mode is fts, never hybrid", () => {
    // Load-bearing: the local backend, which is the only backend this fork
    // ships, throws for `hybrid` and `vector` (`transcript-search.ts`). A
    // `hybrid` default would make the first search of every session fail.
    expect(MESSAGE_SEARCH_DEFAULT_MODE).toBe("fts");
    expect(MESSAGE_SEARCH_MODES).toContain(MESSAGE_SEARCH_DEFAULT_MODE);
  });

  test("the vocabulary is the backend's own three modes", () => {
    expect([...MESSAGE_SEARCH_MODES]).toEqual(["fts", "vector", "hybrid"]);
  });
});

describe("message_search wire shapes", () => {
  test("a minimal command carries the runtime scope and a query", () => {
    const command: MessageSearchCommand = {
      type: "message_search",
      request_id: "search-1",
      runtime,
      query: "needle",
    };
    expect(command.type).toBe("message_search");
    // The scope is the caller's identity; it is not a top-level `agent_id`, so
    // a client cannot widen a search by naming someone else's agent.
    expect(command.runtime.agent_id).toBe("agent-1");
    expect("agent_id" in command).toBe(false);
  });

  test("the scope accepts a missing agent, which the handler refuses", () => {
    // Deliberately allowed by the *type*: the refusal has to be answerable over
    // the wire. A shape the guard rejected would be dropped before any handler
    // ran, and the client would get no answer at all.
    const command: MessageSearchCommand = {
      type: "message_search",
      request_id: "search-2",
      runtime: {},
      query: "needle",
    };
    expect(command.runtime.agent_id).toBeUndefined();
  });

  test("the command union is the one command", () => {
    const command: MessageSearchProtocolCommand = {
      type: "message_search",
      request_id: "search-3",
      runtime,
      query: "needle",
      search_mode: "fts",
      limit: 10,
      conversation_id: "conv-1",
      start_date: "2026-01-01T00:00:00.000Z",
      end_date: "2026-12-31T00:00:00.000Z",
      all_agents: false,
    };
    expect(command.type).toBe("message_search");
  });

  test("the response is the existing MessageSearchResponse array, unprojected", () => {
    const results: MessageSearchResponse = [
      {
        id: "m1",
        message_id: "m1",
        created_at: "2026-01-01T00:00:00.000Z",
        agent_id: "agent-1",
        conversation_id: "conv-1",
      },
    ] as unknown as MessageSearchResponse;
    const response: MessageSearchResponseMessage = {
      type: "message_search_response",
      request_id: "search-4",
      success: true,
      results,
    };

    expect(response.results).toBe(results);
    // The four proposal fields that do not exist anywhere in the search stack.
    // Asserted as absent rather than merely undocumented: adding one is how a
    // second, drifting definition of "a search result" would start.
    for (const invented of ["snippet", "score", "ts", "has_more"]) {
      expect(invented in response).toBe(false);
    }
  });

  test("the response union is the one message", () => {
    const response: MessageSearchProtocolResponseMessage = {
      type: "message_search_response",
      request_id: "search-5",
      success: false,
      results: [],
      error: "invalid_scope",
    };
    expect(response.success).toBe(false);
    expect(response.results).toEqual([]);
  });
});
