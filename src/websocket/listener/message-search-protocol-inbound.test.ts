/**
 * Runtime guard coverage for P-10 `message_search`.
 *
 * The guard's job is narrower than it looks: it decides whether a frame is
 * *structurally* a search request, not whether the search is allowed. The two
 * cases worth pinning are the ones where the boundary is a judgement call:
 *
 * - a **missing or null** `runtime.agent_id` passes here on purpose, because the
 *   handler must refuse it over the wire (a frame rejected here is dropped by
 *   `parseServerMessage` with no response at all);
 * - `vector` / `hybrid` pass here and are refused by the backend, which is the
 *   owner of "which modes are supported" and names the mode in its error.
 *   Only an unknown mode is a shape failure.
 */
import { describe, expect, test } from "bun:test";
import { isMessageSearchCommand } from "@/websocket/listener/message-search-protocol-inbound";

const runtime = { agent_id: "agent-1", conversation_id: "conv-1" };

function command(overrides: Record<string, unknown> = {}): unknown {
  return {
    type: "message_search",
    request_id: "search-1",
    runtime,
    query: "needle",
    ...overrides,
  };
}

describe("isMessageSearchCommand accepts well-formed requests", () => {
  test("minimal request", () => {
    expect(isMessageSearchCommand(command())).toBe(true);
  });

  test("every optional field", () => {
    expect(
      isMessageSearchCommand(
        command({
          search_mode: "fts",
          limit: 10,
          conversation_id: "conv-9",
          start_date: "2026-01-01T00:00:00.000Z",
          end_date: "2026-12-31T00:00:00.000Z",
          all_agents: false,
        }),
      ),
    ).toBe(true);
  });

  test("an empty query is legal; the backend answers []", () => {
    expect(isMessageSearchCommand(command({ query: "" }))).toBe(true);
  });

  test("limit 0 is legal; the backend answers []", () => {
    expect(isMessageSearchCommand(command({ limit: 0 }))).toBe(true);
  });

  test("vector and hybrid pass the shape gate", () => {
    // They are refused by the backend, which is where the mode vocabulary is
    // owned. Rejecting them here would replace `Use "fts"` with a generic error.
    for (const mode of ["vector", "hybrid"]) {
      expect(isMessageSearchCommand(command({ search_mode: mode }))).toBe(true);
    }
  });

  test("an absent agent id passes; the handler refuses it", () => {
    expect(isMessageSearchCommand(command({ runtime: {} }))).toBe(true);
    expect(
      isMessageSearchCommand(command({ runtime: { agent_id: null } })),
    ).toBe(true);
    expect(
      isMessageSearchCommand(
        command({
          runtime: { agent_id: null, conversation_id: "conv-1" },
          all_agents: true,
        }),
      ),
    ).toBe(true);
  });
});

describe("isMessageSearchCommand rejects malformed requests", () => {
  test("wrong discriminant, or not an object", () => {
    for (const value of [
      null,
      undefined,
      "message_search",
      42,
      [],
      command({ type: "message_search_other" }),
    ]) {
      expect(isMessageSearchCommand(value)).toBe(false);
    }
  });

  test("missing or empty request_id", () => {
    expect(isMessageSearchCommand(command({ request_id: undefined }))).toBe(
      false,
    );
    expect(isMessageSearchCommand(command({ request_id: "" }))).toBe(false);
    expect(isMessageSearchCommand(command({ request_id: 7 }))).toBe(false);
  });

  test("query must be a string", () => {
    expect(isMessageSearchCommand(command({ query: undefined }))).toBe(false);
    expect(isMessageSearchCommand(command({ query: 7 }))).toBe(false);
    expect(isMessageSearchCommand(command({ query: ["needle"] }))).toBe(false);
  });

  test("runtime must be a record", () => {
    expect(isMessageSearchCommand(command({ runtime: undefined }))).toBe(false);
    expect(isMessageSearchCommand(command({ runtime: "agent-1" }))).toBe(false);
    expect(isMessageSearchCommand(command({ runtime: [] }))).toBe(false);
  });

  test("an agent id that is present must be a non-empty string", () => {
    // Distinct from absent: a number or an object is a client bug, and the
    // handler's "unscoped" refusal must not answer for it.
    for (const agentId of [7, {}, [], ""]) {
      expect(
        isMessageSearchCommand(command({ runtime: { agent_id: agentId } })),
      ).toBe(false);
    }
  });

  test("an unknown search mode is a shape failure", () => {
    for (const mode of ["semantic", "FTS", "", 7, null]) {
      expect(isMessageSearchCommand(command({ search_mode: mode }))).toBe(
        false,
      );
    }
  });

  test("limit must be a non-negative safe integer", () => {
    for (const limit of [-1, 1.5, "10", Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isMessageSearchCommand(command({ limit }))).toBe(false);
    }
  });

  test("dates must parse as timestamps", () => {
    expect(isMessageSearchCommand(command({ start_date: "not-a-date" }))).toBe(
      false,
    );
    expect(isMessageSearchCommand(command({ end_date: "not-a-date" }))).toBe(
      false,
    );
  });

  test("conversation_id must be a non-empty string", () => {
    expect(isMessageSearchCommand(command({ conversation_id: "" }))).toBe(
      false,
    );
    expect(isMessageSearchCommand(command({ conversation_id: 9 }))).toBe(false);
  });

  test("all_agents must be a boolean", () => {
    for (const allAgents of ["true", 1, null, {}]) {
      expect(isMessageSearchCommand(command({ all_agents: allAgents }))).toBe(
        false,
      );
    }
  });

  test("before and after are not fields, but their presence does not break the guard", () => {
    // The guard is not an allowlist, so an unknown key is ignored rather than
    // rejected — a newer client may send one and the command still runs. What
    // matters is that the handler never reads them: `buildMessageSearchBody`
    // is the only place the body is shaped, and it names each field.
    expect(isMessageSearchCommand(command({ before: "x", after: "y" }))).toBe(
      true,
    );
  });
});
