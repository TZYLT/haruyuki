/**
 * Local MCP server configuration over the app-server protocol.
 *
 * MCP servers are per-agent settings the TUI reads and writes in-process
 * (`/config mcp`, `settingsManager.getMcpServers`). A desktop client cannot: the
 * settings file is the engine's own store, its in-memory copy is what the next
 * write persists, and the engine's own home discovery deliberately refuses to
 * touch that file. These two commands are the smallest surface that lets a
 * client list one agent's servers and replace that list, with the engine owning
 * validation, persistence and the read-back.
 *
 * Values are returned as stored, including `env` and `headers`, which can hold
 * tokens. That matches the existing `secret_list` contract: the wire is the
 * local socket, and masking is a client-side presentation rule. A client that
 * hides a value must still send the real one back on an unrelated edit, since
 * `mcp_servers_set` replaces the whole list.
 */

/** The three transports the engine connects. */
export type McpTransportWire = "stdio" | "http" | "sse";

/** A server launched as a child process. */
export interface McpStdioServerWire {
  /** Unique within one agent's list; this is what the TUI manager keys on. */
  name: string;
  transport: "stdio";
  command: string;
  args?: string[];
  /** Environment added to the child; values are returned as stored. */
  env?: Record<string, string>;
  cwd?: string;
}

/** A server reached over HTTP or SSE. */
export interface McpRemoteServerWire {
  name: string;
  transport: "http" | "sse";
  url: string;
  /** Request headers; values are returned as stored. */
  headers?: Record<string, string>;
}

export type McpServerWire = McpStdioServerWire | McpRemoteServerWire;

/**
 * Read one agent's configured MCP servers.
 *
 * `agent_id` is required and names the agent the list belongs to; it is not a
 * runtime scope because the list is agent-wide, not conversation-wide.
 */
export interface McpServersGetCommand {
  type: "mcp_servers_get";
  request_id: string;
  agent_id: string;
}

/**
 * The stored list, oldest entry first (its stored order).
 *
 * `servers` is always present: an agent with none configured is
 * `success: true, servers: []`.
 */
export interface McpServersGetResponseMessage {
  type: "mcp_servers_get_response";
  request_id: string;
  success: boolean;
  servers: McpServerWire[];
  error?: string;
}

/**
 * Replace one agent's configured MCP servers.
 *
 * Replace, not merge: the TUI's `/config mcp` writes the whole list, and a merge
 * verb would need per-entry identity the store does not have (names are unique
 * only by convention). A client edits the list it read and sends it back whole.
 *
 * The command persists the list; it does not connect the servers. The engine's
 * live MCP connections belong to the run that opens them (`haruyuki mcp …` or
 * the TUI manager), so nothing here needs a browser or a provider round trip.
 */
export interface McpServersSetCommand {
  type: "mcp_servers_set";
  request_id: string;
  agent_id: string;
  servers: McpServerWire[];
}

/**
 * The list as stored after the write.
 *
 * Answered from the store, not echoed from the request: a client that renders
 * the reply sees what the engine actually holds. A rejected list is
 * `success: false` with `servers` unchanged (the previous list) and an `error`
 * naming what was wrong; nothing is written in that case.
 */
export interface McpServersSetResponseMessage {
  type: "mcp_servers_set_response";
  request_id: string;
  success: boolean;
  servers: McpServerWire[];
  error?: string;
}
