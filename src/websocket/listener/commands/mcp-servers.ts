import type WebSocket from "ws";
import type { McpServerConfig } from "@/mcp-client";
import { settingsManager } from "@/settings-manager";
import type {
  McpServersGetCommand,
  McpServersGetResponseMessage,
  McpServersSetCommand,
  McpServersSetResponseMessage,
  McpServerWire,
} from "@/types/mcp-protocol";
import { getErrorMessage } from "@/utils/error";
import {
  isMcpServersGetCommand,
  isMcpServersSetCommand,
} from "@/websocket/listener/mcp-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * Local MCP server configuration for app-server clients.
 *
 * The store is the engine's own per-agent settings (`mcpServers` in
 * `~/.haruyuki/settings.json`), which the TUI reads and writes in-process. This
 * module is the wire face of exactly that pair of operations: read one agent's
 * list, replace it, then answer from the store so a client renders what was
 * actually persisted.
 *
 * Deliberately absent: connecting the servers. Opening a connection (and, for
 * an OAuth-protected server, a browser) belongs to the run that needs the
 * tools — `haruyuki mcp …` or the TUI manager — not to a settings write. A
 * client that wants tool names asks the engine's own MCP command surface.
 */

export type McpServersProtocolContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

const TRANSPORTS = new Set(["stdio", "http", "sse"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stringRecord(
  value: unknown,
): Record<string, string> | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const entries: Array<[string, string]> = [];
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return null;
    entries.push([key, entry]);
  }
  return Object.fromEntries(entries);
}

function stringArray(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  if (value.some((entry) => typeof entry !== "string")) return null;
  return value as string[];
}

/**
 * One list entry as the engine's own config, or a reason it is not.
 *
 * Unknown fields are ignored rather than refused: the wire carries the fields
 * the engine connects with, and a newer client's extra metadata must not make
 * a valid server unsettable.
 */
function parseServer(
  value: unknown,
  index: number,
): { config: McpServerConfig } | { error: string } {
  const label = `servers[${index}]`;
  if (!isRecord(value)) return { error: `${label}: expected an object` };
  const name = value.name;
  if (typeof name !== "string" || name.length === 0) {
    return { error: `${label}: name is required` };
  }
  const transport = value.transport;
  if (typeof transport !== "string" || !TRANSPORTS.has(transport)) {
    return { error: `${label}: transport must be stdio, http or sse` };
  }

  if (transport === "stdio") {
    const command = value.command;
    if (typeof command !== "string" || command.length === 0) {
      return { error: `${label}: a stdio server needs a command` };
    }
    const args = stringArray(value.args);
    if (args === null) return { error: `${label}: args must be strings` };
    const env = stringRecord(value.env);
    if (env === null) {
      return { error: `${label}: env must map names to string values` };
    }
    const cwd = value.cwd;
    if (cwd !== undefined && typeof cwd !== "string") {
      return { error: `${label}: cwd must be a string` };
    }
    return {
      config: {
        name,
        transport: "stdio",
        command,
        ...(args === undefined ? {} : { args }),
        ...(env === undefined ? {} : { env }),
        ...(cwd === undefined ? {} : { cwd }),
      },
    };
  }

  const url = value.url;
  if (typeof url !== "string" || url.length === 0) {
    return { error: `${label}: an ${transport} server needs a url` };
  }
  const headers = stringRecord(value.headers);
  if (headers === null) {
    return { error: `${label}: headers must map names to string values` };
  }
  // The two remote transports share their fields but not their discriminant,
  // and the engine's config type keeps them as separate members.
  return {
    config:
      transport === "http"
        ? {
            name,
            transport: "http",
            url,
            ...(headers === undefined ? {} : { headers }),
          }
        : {
            name,
            transport: "sse",
            url,
            ...(headers === undefined ? {} : { headers }),
          },
  };
}

/** Project the engine's config onto the wire, field for field. */
export function toMcpServerWire(config: McpServerConfig): McpServerWire {
  if (config.transport === "http" || config.transport === "sse") {
    return {
      name: config.name,
      transport: config.transport,
      url: config.url,
      ...(config.headers === undefined ? {} : { headers: config.headers }),
    };
  }
  return {
    name: config.name,
    transport: "stdio",
    command: config.command,
    ...(config.args === undefined ? {} : { args: config.args }),
    ...(config.env === undefined ? {} : { env: config.env }),
    ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
  };
}

/** Read one agent's stored list, or why it could not be read. */
export function readMcpServers(
  agentId: string,
): { servers: McpServerWire[] } | { error: string } {
  try {
    return {
      servers: settingsManager.getMcpServers(agentId).map(toMcpServerWire),
    };
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
}

/**
 * Validate and store one agent's list.
 *
 * The list is written whole because that is how the engine's store works: the
 * per-agent settings entry carries one array, and a partial update would need
 * per-entry identity the store does not have.
 */
export function writeMcpServers(
  agentId: string,
  value: unknown,
): { ok: true } | { error: string } {
  if (!Array.isArray(value)) {
    return { error: "servers must be an array" };
  }
  const configs: McpServerConfig[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const parsed = parseServer(value[index], index);
    if ("error" in parsed) return { error: parsed.error };
    // Names key the engine's live connections, so a duplicate would make one
    // entry unreachable; refuse instead of silently keeping the first.
    if (seen.has(parsed.config.name)) {
      return {
        error: `servers[${index}]: duplicate name ${parsed.config.name}`,
      };
    }
    seen.add(parsed.config.name);
    configs.push(parsed.config);
  }
  try {
    settingsManager.setMcpServers(agentId, configs);
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
  return { ok: true };
}

async function persist(): Promise<string | null> {
  try {
    await settingsManager.flush();
    return null;
  } catch (error) {
    return getErrorMessage(error);
  }
}

export async function handleMcpServersGetCommand(
  command: McpServersGetCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): Promise<void> {
  const read = readMcpServers(command.agent_id);
  const response: McpServersGetResponseMessage =
    "error" in read
      ? {
          type: "mcp_servers_get_response",
          request_id: command.request_id,
          success: false,
          servers: [],
          error: read.error,
        }
      : {
          type: "mcp_servers_get_response",
          request_id: command.request_id,
          success: true,
          servers: read.servers,
        };
  safeSocketSend(
    socket,
    response,
    "listener_mcp_send_failed",
    "listener_mcp_protocol",
  );
}

export async function handleMcpServersSetCommand(
  command: McpServersSetCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): Promise<void> {
  const written = writeMcpServers(command.agent_id, command.servers);
  let error: string | null = "error" in written ? written.error : null;
  if (error === null) {
    error = await persist();
  }
  // Answered from the store either way: on success that is the write-back, on
  // failure it is the list the client should keep showing.
  const stored = readMcpServers(command.agent_id);
  const response: McpServersSetResponseMessage = {
    type: "mcp_servers_set_response",
    request_id: command.request_id,
    success: error === null,
    servers: "error" in stored ? [] : stored.servers,
    ...(error === null ? {} : { error }),
  };
  safeSocketSend(
    socket,
    response,
    "listener_mcp_send_failed",
    "listener_mcp_protocol",
  );
}

/**
 * Dispatch the local MCP configuration family. Returns `false` for every other
 * command so the listener's chain can offer it to the next family.
 */
export function handleMcpServersProtocolCommand(
  parsed: unknown,
  context: McpServersProtocolContext,
): boolean {
  const { socket, safeSocketSend, runDetachedListenerTask } = context;
  if (isMcpServersGetCommand(parsed)) {
    const command = parsed;
    runDetachedListenerTask("mcp_servers_get_command", async () => {
      await handleMcpServersGetCommand(command, socket, safeSocketSend);
    });
    return true;
  }
  if (isMcpServersSetCommand(parsed)) {
    const command = parsed;
    runDetachedListenerTask("mcp_servers_set_command", async () => {
      await handleMcpServersSetCommand(command, socket, safeSocketSend);
    });
    return true;
  }
  return false;
}
