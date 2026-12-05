/**
 * Local MCP configuration over the app-server protocol.
 *
 * The handlers read and write the real per-agent settings store under a temp
 * harness home, so these cases cover what a settings page depends on: the list
 * round-trips through the store, the reply is read back from the store rather
 * than echoed, a malformed list is refused without touching what was stored,
 * and the guard/dispatch split keeps a malformed frame answerable.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { settingsManager } from "@/settings-manager";
import type {
  McpRemoteServerWire,
  McpServersGetResponseMessage,
  McpServersSetResponseMessage,
  McpStdioServerWire,
} from "@/types/mcp-protocol";
import {
  handleMcpServersGetCommand,
  handleMcpServersProtocolCommand,
  handleMcpServersSetCommand,
} from "./mcp-servers";
import type { SafeSocketSend } from "./types";

const AGENT = "agent-mcp";
const OTHER_AGENT = "agent-mcp-other";

const previousHome = process.env.HOME;
const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let testHome: string;
let sent: Array<Record<string, unknown>>;
const socket = {} as WebSocket;

function capture(): SafeSocketSend {
  return (_socket, payload) => {
    sent.push(payload as Record<string, unknown>);
    return true;
  };
}

async function get(agentId = AGENT): Promise<McpServersGetResponseMessage> {
  sent = [];
  await handleMcpServersGetCommand(
    { type: "mcp_servers_get", request_id: "req-get", agent_id: agentId },
    socket,
    capture(),
  );
  return sent.at(-1) as unknown as McpServersGetResponseMessage;
}

async function set(
  servers: unknown,
  agentId = AGENT,
): Promise<McpServersSetResponseMessage> {
  sent = [];
  await handleMcpServersSetCommand(
    {
      type: "mcp_servers_set",
      request_id: "req-set",
      agent_id: agentId,
      servers: servers as never,
    },
    socket,
    capture(),
  );
  return sent.at(-1) as unknown as McpServersSetResponseMessage;
}

function storedSettings(): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(testHome, "settings.json"), "utf8"),
  ) as Record<string, unknown>;
}

const STDIO: McpStdioServerWire = {
  name: "files",
  transport: "stdio",
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  env: { TOKEN: "secret-value" },
};
const HTTP: McpRemoteServerWire = {
  name: "notion",
  transport: "http",
  url: "https://mcp.example.test/mcp",
  headers: { Authorization: "Bearer secret-value" },
};

beforeEach(async () => {
  await settingsManager.reset();
  testHome = await mkdtemp(join(tmpdir(), "hryk-mcp-servers-"));
  process.env.HARUYUKI_HOME = testHome;
  process.env.HOME = testHome;
  await settingsManager.initialize();
  sent = [];
});

afterEach(async () => {
  await settingsManager.reset();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  await rm(testHome, { recursive: true, force: true });
});

describe("mcp_servers_get", () => {
  test("an agent with no servers is success with an empty list", async () => {
    const response = await get();
    expect(response).toMatchObject({
      type: "mcp_servers_get_response",
      request_id: "req-get",
      success: true,
      servers: [],
    });
  });

  test("reads back what was stored for that agent only", async () => {
    expect((await set([STDIO, HTTP])).success).toBe(true);
    const response = await get();
    expect(response.servers).toEqual([STDIO, HTTP]);
    // Another agent's list is its own.
    expect((await get(OTHER_AGENT)).servers).toEqual([]);
  });
});

describe("mcp_servers_set", () => {
  test("persists the list and answers from the store", async () => {
    const response = await set([STDIO]);
    expect(response).toMatchObject({
      type: "mcp_servers_set_response",
      request_id: "req-set",
      success: true,
      servers: [STDIO],
    });
    expect(settingsManager.getMcpServers(AGENT)).toEqual([
      expect.objectContaining({ name: "files", command: "npx" }),
    ]);
    // The reply is a read-back, and the file on disk agrees with it.
    const settings = storedSettings();
    const agents = settings.agents as Array<{
      agentId: string;
      mcpServers?: unknown;
    }>;
    expect(agents.find((entry) => entry.agentId === AGENT)?.mcpServers).toEqual(
      [STDIO],
    );
  });

  test("an empty list removes the agent's servers", async () => {
    expect((await set([STDIO])).success).toBe(true);
    const response = await set([]);
    expect(response).toMatchObject({ success: true, servers: [] });
    expect(settingsManager.getMcpServers(AGENT)).toEqual([]);
  });

  test.each([
    ["a non-array", { name: "x" }, "servers must be an array"],
    ["an entry that is not an object", ["x"], "servers[0]: expected an object"],
    [
      "a missing name",
      [{ transport: "stdio", command: "x" }],
      "servers[0]: name is required",
    ],
    [
      "an unknown transport",
      [{ name: "x", transport: "grpc" }],
      "servers[0]: transport must be stdio, http or sse",
    ],
    [
      "a stdio entry without a command",
      [{ name: "x", transport: "stdio" }],
      "servers[0]: a stdio server needs a command",
    ],
    [
      "non-string args",
      [{ name: "x", transport: "stdio", command: "c", args: [1] }],
      "servers[0]: args must be strings",
    ],
    [
      "non-string env values",
      [{ name: "x", transport: "stdio", command: "c", env: { A: 1 } }],
      "servers[0]: env must map names to string values",
    ],
    [
      "a remote entry without a url",
      [{ name: "x", transport: "http" }],
      "servers[0]: an http server needs a url",
    ],
    [
      "non-string headers",
      [{ name: "x", transport: "sse", url: "u", headers: { A: 1 } }],
      "servers[0]: headers must map names to string values",
    ],
    [
      "a duplicate name",
      [STDIO, { ...STDIO }],
      "servers[1]: duplicate name files",
    ],
  ])("refuses %s without writing", async (_label, servers, error) => {
    expect((await set([STDIO, HTTP])).success).toBe(true);
    const response = await set(servers);
    expect(response.success).toBe(false);
    expect(response.error).toBe(error as string);
    // The refused write leaves the previous list in place, and the reply says
    // so — that is what the client keeps showing.
    expect(response.servers).toEqual([STDIO, HTTP]);
    expect(settingsManager.getMcpServers(AGENT)).toEqual([
      expect.objectContaining({ name: "files" }),
      expect.objectContaining({ name: "notion" }),
    ]);
  });

  test("ignores unknown fields instead of refusing the entry", async () => {
    const response = await set([{ ...STDIO, future_field: { nested: true } }]);
    expect(response).toMatchObject({ success: true, servers: [STDIO] });
  });
});

describe("handleMcpServersProtocolCommand", () => {
  test("dispatches this family and leaves others to the chain", async () => {
    const tasks: Array<() => Promise<void>> = [];
    const context = {
      socket,
      safeSocketSend: capture(),
      runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
        tasks.push(task);
      },
    };
    expect(
      handleMcpServersProtocolCommand({ type: "topic_list" }, context),
    ).toBe(false);
    expect(tasks).toEqual([]);

    expect(
      handleMcpServersProtocolCommand(
        { type: "mcp_servers_get", request_id: "req-1", agent_id: AGENT },
        context,
      ),
    ).toBe(true);
    expect(tasks).toHaveLength(1);
    await tasks[0]?.();
    expect(sent.at(-1)).toMatchObject({
      type: "mcp_servers_get_response",
      request_id: "req-1",
    });

    // A malformed list is still this family's frame: the handler refuses it
    // rather than the parser dropping it and the client timing out.
    expect(
      handleMcpServersProtocolCommand(
        {
          type: "mcp_servers_set",
          request_id: "req-2",
          agent_id: AGENT,
          servers: "nope",
        },
        context,
      ),
    ).toBe(true);
    expect(tasks).toHaveLength(2);
    await tasks[1]?.();
    expect(sent.at(-1)).toMatchObject({
      type: "mcp_servers_set_response",
      request_id: "req-2",
      success: false,
    });

    // An empty agent id is not this family's frame.
    expect(
      handleMcpServersProtocolCommand(
        { type: "mcp_servers_get", request_id: "req-3", agent_id: "" },
        context,
      ),
    ).toBe(false);
  });
});

describe("isolation of the configuration family", () => {
  /**
   * A settings write must never reach the network, start a process or open a
   * real user configuration directory: connecting servers (and, for an
   * OAuth-protected one, launching a browser) belongs to the run that needs the
   * tools. This suite pins that at both the source and the runtime level.
   */
  const HANDLER_SOURCE = readFileSync(
    new URL("./mcp-servers.ts", import.meta.url),
    "utf8",
  );

  test("the handler imports no client, process or network module at runtime", () => {
    // The config type is imported with `import type` and is erased at build
    // time; only a value import could open a connection or a process.
    const valueImports = [
      ...HANDLER_SOURCE.matchAll(/import\s+(?!type\b)[^;]*?from\s+"([^"]+)"/g),
    ].map((match) => match[1]);
    for (const forbidden of [
      "@/mcp-client",
      "@/mcp-runtime",
      "@/mcp-oauth",
      "node:child_process",
      "node:net",
      "node:http",
      "node:https",
      "node:tls",
    ]) {
      expect(valueImports).not.toContain(forbidden);
    }
    // It does import the type, so the assertion above cannot pass by accident.
    expect(HANDLER_SOURCE).toContain(
      'import type { McpServerConfig } from "@/mcp-client"',
    );
  });

  test("reading and writing spawns nothing and opens no socket", async () => {
    const connect = spyOn(Socket.prototype, "connect");
    const spawn = spyOn(Bun, "spawn");
    const fetchCalls = spyOn(globalThis, "fetch");
    try {
      expect((await get()).success).toBe(true);
      expect((await set([STDIO, HTTP])).success).toBe(true);
      expect((await set("nope")).success).toBe(false);
      expect(connect).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(fetchCalls).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
      spawn.mockRestore();
      fetchCalls.mockRestore();
    }
  });

  test("the store it writes is the temp harness home, not the user's", async () => {
    expect((await set([STDIO])).success).toBe(true);
    // The only file this suite touched is the settings file of the home the
    // case redirected to, and it holds exactly what the reply reported.
    expect(process.env.HARUYUKI_HOME).toBe(testHome);
    expect(storedSettings().agents).toEqual([
      expect.objectContaining({ agentId: AGENT }),
    ]);
  });
});
