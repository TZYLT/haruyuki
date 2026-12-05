/**
 * The local MCP configuration guards claim the envelope only: discriminant,
 * request id and the agent the list belongs to. A malformed `servers` value
 * stays this family's frame so the handler can refuse it instead of the parser
 * dropping it as unknown (which would leave the client waiting out a timeout).
 */
import { describe, expect, test } from "bun:test";
import {
  isMcpServersGetCommand,
  isMcpServersSetCommand,
} from "./mcp-protocol-inbound";

describe("isMcpServersGetCommand", () => {
  test("accepts a request with an id and an agent", () => {
    expect(
      isMcpServersGetCommand({
        type: "mcp_servers_get",
        request_id: "req-1",
        agent_id: "agent-1",
      }),
    ).toBe(true);
  });

  test("rejects a missing or empty identity", () => {
    expect(
      isMcpServersGetCommand({
        type: "mcp_servers_get",
        request_id: "",
        agent_id: "agent-1",
      }),
    ).toBe(false);
    expect(
      isMcpServersGetCommand({ type: "mcp_servers_get", request_id: "req-1" }),
    ).toBe(false);
    expect(
      isMcpServersGetCommand({
        type: "mcp_servers_get",
        request_id: "req-1",
        agent_id: "",
      }),
    ).toBe(false);
    expect(
      isMcpServersGetCommand({
        type: "mcp_servers_get",
        request_id: "req-1",
        agent_id: 7,
      }),
    ).toBe(false);
  });

  test("rejects another discriminant and non-objects", () => {
    expect(
      isMcpServersGetCommand({
        type: "mcp_servers_set",
        request_id: "req-1",
        agent_id: "agent-1",
      }),
    ).toBe(false);
    expect(isMcpServersGetCommand(null)).toBe(false);
    expect(isMcpServersGetCommand([])).toBe(false);
  });
});

describe("isMcpServersSetCommand", () => {
  test("claims the frame even when the list is malformed", () => {
    // Envelope-only on purpose: `servers` is the handler's value domain, and
    // the client must get a refusal it can correlate.
    for (const servers of [undefined, "nope", 3, {}, [{ name: "" }]]) {
      expect(
        isMcpServersSetCommand({
          type: "mcp_servers_set",
          request_id: "req-1",
          agent_id: "agent-1",
          servers,
        }),
      ).toBe(true);
    }
  });

  test("rejects a frame without an envelope", () => {
    expect(
      isMcpServersSetCommand({
        type: "mcp_servers_set",
        agent_id: "agent-1",
        servers: [],
      }),
    ).toBe(false);
    expect(
      isMcpServersSetCommand({
        type: "mcp_servers_set",
        request_id: "req-1",
        servers: [],
      }),
    ).toBe(false);
  });
});
