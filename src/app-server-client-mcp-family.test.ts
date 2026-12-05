/**
 * `mcp_servers_get` / `mcp_servers_set` wrapper coverage.
 *
 * Same reason as the workflow family's own file: the shared family table's file
 * is close to the source-size ceiling, and this pair has one shape to pin — the
 * discriminant, the agent the list belongs to, and response correlation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeClient,
  expectFamilyCorrelation,
  FakeSocket,
  sentCommand,
} from "@/test-utils/app-server-client-harness";

afterEach(() => {
  FakeSocket.instances = [];
});

describe("local MCP configuration family helpers", () => {
  test("both wrappers send their discriminant and correlate their response", async () => {
    await expectFamilyCorrelation([
      {
        name: "mcpServersGet",
        expectedType: "mcp_servers_get",
        responseType: "mcp_servers_get_response",
        body: { agent_id: "agent-1" },
        invoke: (client) => client.mcpServersGet({ agent_id: "agent-1" }),
      },
      {
        name: "mcpServersSet",
        expectedType: "mcp_servers_set",
        responseType: "mcp_servers_set_response",
        body: {
          agent_id: "agent-1",
          servers: [{ name: "files", transport: "stdio", command: "npx" }],
        },
        invoke: (client) =>
          client.mcpServersSet({
            agent_id: "agent-1",
            servers: [{ name: "files", transport: "stdio", command: "npx" }],
          }),
      },
    ]);
  });

  test("the set frame forwards the whole list and the agent, not a runtime", async () => {
    const { client, socket } = createFakeClient();
    const servers = [
      {
        name: "files",
        transport: "stdio" as const,
        command: "npx",
        args: ["-y", "server"],
      },
      {
        name: "notion",
        transport: "http" as const,
        url: "https://mcp.example.test/mcp",
        headers: { Authorization: "Bearer token" },
      },
    ];
    const pending = client.mcpServersSet({ agent_id: "agent-1", servers });
    expect(sentCommand(socket)).toMatchObject({
      type: "mcp_servers_set",
      agent_id: "agent-1",
      servers,
    });
    // The list is agent-wide, so the wire must not grow a `runtime` field that
    // would make the write look conversation-scoped.
    expect(sentCommand(socket)).not.toHaveProperty("runtime");

    const response = {
      type: "mcp_servers_set_response",
      request_id: sentCommand(socket).request_id,
      success: true,
      servers,
    };
    socket.receive(response);
    expect(await pending).toEqual(response as never);
    client.close();
  });
});
