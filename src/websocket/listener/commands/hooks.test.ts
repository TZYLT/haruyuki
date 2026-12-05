/**
 * Hooks configuration over the app-server protocol.
 *
 * The handlers read and write the real settings stores under a temporary
 * harness home and a temporary working directory, so these cases cover what a
 * settings page depends on: each of the three layers round-trips through its own
 * file, the reply is the layer as stored, a refused write changes nothing, and a
 * read-only or unresolvable layer is refused with the reason a user can act on.
 *
 * They also pin the two boundaries the wire is not allowed to cross: the layer
 * is resolved from the listener's own directory (a request carrying a path is
 * refused), and saving never runs a hook.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { loadHooksFromLocation } from "@/hooks/writer";
import { settingsManager } from "@/settings-manager";
import type {
  HooksConfigGetResponseMessage,
  HooksConfigSetResponseMessage,
} from "@/types/hooks-protocol";
import { resolveListenerWorkingDirectory } from "@/websocket/listener/hooks-layer";
import {
  DEFAULT_HOOKS_DEPENDENCIES,
  type HooksConfigDependencies,
  handleHooksConfigGetCommand,
  handleHooksConfigSetCommand,
  handleHooksProtocolCommand,
} from "./hooks";
import type { SafeSocketSend } from "./types";

const previousHome = process.env.HOME;
const previousHaruyukiHome = process.env.HARUYUKI_HOME;
const previousCwd = process.cwd();

let testHome: string;
let testCwd: string;
let sent: Array<Record<string, unknown>>;

const socket = {} as WebSocket;

function capture(): SafeSocketSend {
  return (_socket, payload) => {
    sent.push(payload as Record<string, unknown>);
    return true;
  };
}

function userFile(): string {
  return join(testHome, "settings.json");
}
function projectFile(): string {
  return join(testCwd, ".haruyuki", "settings.json");
}
function localFile(): string {
  return join(testCwd, ".haruyuki", "settings.local.json");
}

async function get(
  scope: unknown,
  extra: Record<string, unknown> = {},
  deps?: HooksConfigDependencies,
): Promise<HooksConfigGetResponseMessage> {
  sent = [];
  await handleHooksConfigGetCommand(
    {
      type: "hooks_config_get",
      request_id: "req-get",
      scope: scope as never,
      ...extra,
    },
    socket,
    capture(),
    deps,
  );
  return sent.at(-1) as unknown as HooksConfigGetResponseMessage;
}

async function set(
  scope: unknown,
  hooks: unknown,
  extra: Record<string, unknown> = {},
  deps?: HooksConfigDependencies,
): Promise<HooksConfigSetResponseMessage> {
  sent = [];
  await handleHooksConfigSetCommand(
    {
      type: "hooks_config_set",
      request_id: "req-set",
      scope: scope as never,
      hooks: hooks as never,
      ...extra,
    },
    socket,
    capture(),
    deps,
  );
  return sent.at(-1) as unknown as HooksConfigSetResponseMessage;
}

function storedHooks(file: string): unknown {
  if (!existsSync(file)) return undefined;
  return (JSON.parse(readFileSync(file, "utf8")) as { hooks?: unknown }).hooks;
}

const CONFIG = {
  PreToolUse: [
    {
      matcher: "Bash",
      hooks: [{ type: "command" as const, command: "echo hi" }],
    },
  ],
  Stop: [
    {
      hooks: [
        { type: "command" as const, command: "echo done", timeout: 5000 },
      ],
    },
  ],
};

beforeEach(async () => {
  await settingsManager.reset();
  testHome = await mkdtemp(join(tmpdir(), "hryk-hooks-home-"));
  testCwd = await mkdtemp(join(tmpdir(), "hryk-hooks-cwd-"));
  process.env.HARUYUKI_HOME = testHome;
  process.env.HOME = testHome;
  process.chdir(testCwd);
  await settingsManager.initialize();
  sent = [];
});

afterEach(async () => {
  for (const file of [userFile(), projectFile(), localFile()]) {
    try {
      chmodSync(file, 0o666);
    } catch {
      // The file may not exist in this case.
    }
  }
  await settingsManager.reset().catch(() => {});
  process.chdir(previousCwd);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  await rm(testHome, { recursive: true, force: true });
  await rm(testCwd, { recursive: true, force: true });
});

describe("hooks_config_get", () => {
  test("an unconfigured user layer is success with an empty object", async () => {
    const response = await get("user");
    expect(response).toMatchObject({
      type: "hooks_config_get_response",
      request_id: "req-get",
      success: true,
      scope: "user",
      hooks: {},
    });
  });

  test("each layer reads its own file", async () => {
    expect((await set("user", CONFIG)).success).toBe(true);
    mkdirSync(join(testCwd, ".haruyuki"), { recursive: true });
    writeFileSync(
      projectFile(),
      JSON.stringify({
        hooks: {
          disabled: true,
          Stop: [{ hooks: [{ type: "command", command: "p" }] }],
        },
      }),
    );
    writeFileSync(
      localFile(),
      JSON.stringify({
        hooks: {
          Notification: [{ hooks: [{ type: "command", command: "l" }] }],
        },
      }),
    );

    expect((await get("user")).hooks).toEqual(CONFIG);
    expect((await get("project")).hooks).toEqual({
      disabled: true,
      Stop: [{ hooks: [{ type: "command", command: "p" }] }],
    });
    expect((await get("project-local")).hooks).toEqual({
      Notification: [{ hooks: [{ type: "command", command: "l" }] }],
    });
  });

  test("a project layer written to disk is visible before its cache is warm", async () => {
    mkdirSync(join(testCwd, ".haruyuki"), { recursive: true });
    writeFileSync(projectFile(), JSON.stringify({ hooks: CONFIG }));
    settingsManager.clearCaches();

    const response = await get("project");
    expect(response.success).toBe(true);
    expect(response.hooks).toEqual(CONFIG);
  });

  test("a request that carries a path is refused instead of ignored", async () => {
    const response = await get("user", { working_directory: testCwd });
    expect(response.success).toBe(false);
    expect(response.error).toContain("invalid_hooks_request");
    expect(response.hooks).toEqual({});
  });
});

describe("hooks_config_set", () => {
  test("writes the user layer and answers from the store", async () => {
    const response = await set("user", CONFIG);
    expect(response).toMatchObject({
      success: true,
      scope: "user",
      hooks: CONFIG,
    });
    expect(storedHooks(userFile())).toEqual(CONFIG);
    // The TUI's own reader sees the same value the wire answered with.
    expect(loadHooksFromLocation("user")).toEqual(CONFIG);
    expect((await get("user")).hooks).toEqual(CONFIG);
  });

  test("writes the project layer under the listener's own directory", async () => {
    const response = await set("project", CONFIG);
    expect(response).toMatchObject({ success: true, scope: "project" });
    expect(storedHooks(projectFile())).toEqual(CONFIG);
    // The user layer is a different file and stays untouched.
    expect(storedHooks(userFile())).toBeUndefined();
    expect((await get("project")).hooks).toEqual(CONFIG);
  });

  test("writes the project-local layer to settings.local.json", async () => {
    const response = await set("project-local", CONFIG);
    expect(response).toMatchObject({ success: true, scope: "project-local" });
    expect(storedHooks(localFile())).toEqual(CONFIG);
    expect(storedHooks(projectFile())).toBeUndefined();
    expect((await get("project-local")).hooks).toEqual(CONFIG);
  });

  test("a request that carries a path is refused and writes nothing", async () => {
    const save = spyOn(DEFAULT_HOOKS_DEPENDENCIES, "save");
    try {
      const response = await set("user", CONFIG, { path: userFile() });
      expect(response.success).toBe(false);
      expect(response.error).toContain("invalid_hooks_request");
      expect(save).not.toHaveBeenCalled();
      expect(storedHooks(userFile())).toBeUndefined();
    } finally {
      save.mockRestore();
    }
  });

  test.each([["an unknown scope", "global", CONFIG, "invalid_hooks_scope"]])(
    "refuses %s without writing",
    async (_label, scope, hooks, error) => {
      const response = await set(scope, hooks);
      expect(response.success).toBe(false);
      expect(response.error).toContain(error as string);
      expect(response.scope).toBe(scope as string);
      expect(storedHooks(userFile())).toBeUndefined();
    },
  );

  test.each([
    ["an unknown event", { PreTooluse: [] }, "is not a hook event"],
    [
      "a duplicate matcher",
      {
        PreToolUse: [
          { matcher: "Bash", hooks: [] },
          { matcher: "Bash", hooks: [] },
        ],
      },
      "appears twice",
    ],
    [
      "a matcher on a simple event",
      { Stop: [{ matcher: "x", hooks: [] }] },
      "no matcher pattern",
    ],
    [
      "a prompt hook on an unsupported event",
      { Notification: [{ hooks: [{ type: "prompt", prompt: "p" }] }] },
      "not supported on Notification",
    ],
    ["a non-object layer", "nope", "hooks must be an object"],
    [
      "a non-boolean disabled",
      { disabled: "yes" },
      "disabled must be a boolean",
    ],
    [
      "a command hook without a command",
      { Stop: [{ hooks: [{ type: "command" }] }] },
      "needs a command",
    ],
    [
      "a non-integer timeout",
      { Stop: [{ hooks: [{ type: "command", command: "c", timeout: 1.5 }] }] },
      "timeout must be a positive integer",
    ],
  ])(
    "refuses %s, leaving the stored layer intact",
    async (_label, hooks, error) => {
      expect((await set("user", CONFIG)).success).toBe(true);
      const before = readFileSync(userFile(), "utf8");

      const response = await set("user", hooks);
      expect(response.success).toBe(false);
      expect(response.error).toContain("invalid_hooks_config");
      expect(response.error).toContain(error as string);
      // Zero write: the file is byte-identical and the reply shows the old layer.
      expect(readFileSync(userFile(), "utf8")).toBe(before);
      expect(response.hooks).toEqual(CONFIG);
    },
  );

  test("ignores unknown fields inside a hook instead of refusing it", async () => {
    const response = await set("user", {
      Stop: [{ hooks: [{ type: "command", command: "c", future: 1 }] }],
    });
    expect(response).toMatchObject({
      success: true,
      hooks: { Stop: [{ hooks: [{ type: "command", command: "c" }] }] },
    });
  });
});

describe("an unwritable layer", () => {
  test("a read-only settings file is refused with the read-only reason", async () => {
    expect((await set("user", CONFIG)).success).toBe(true);
    chmodSync(userFile(), 0o444);
    const before = readFileSync(userFile(), "utf8");

    const response = await set("user", { disabled: true });
    expect(response.success).toBe(false);
    expect(response.error).toContain("hooks_config_unwritable");
    expect(response.error).toContain("user layer");
    expect(response.error).toContain("read-only");
    // Zero write: the file still holds the previous configuration.
    expect(readFileSync(userFile(), "utf8")).toBe(before);
    expect(response.hooks).toEqual(CONFIG);
  });

  test("a permission failure is reported as permission, not as a bad shape", async () => {
    const denied = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    const save = spyOn(DEFAULT_HOOKS_DEPENDENCIES, "save");
    try {
      const response = await set(
        "user",
        CONFIG,
        {},
        {
          ...DEFAULT_HOOKS_DEPENDENCIES,
          probe: () => {
            throw denied;
          },
        },
      );
      expect(response.success).toBe(false);
      expect(response.error).toContain("(permission)");
      expect(save).not.toHaveBeenCalled();
      expect(storedHooks(userFile())).toBeUndefined();
    } finally {
      save.mockRestore();
    }
  });

  test("a project path that is a file, not a directory, is refused before the write", async () => {
    writeFileSync(join(testCwd, ".haruyuki"), "not a directory");

    const response = await set("project", CONFIG);
    expect(response.success).toBe(false);
    expect(response.error).toContain("hooks_config_unwritable");
    expect(response.error).toContain("(path)");
    expect(readFileSync(join(testCwd, ".haruyuki"), "utf8")).toBe(
      "not a directory",
    );
  });

  test("a project layer that would be the user settings file is refused", async () => {
    // Without an explicit harness home the root is `<home>/.haruyuki`, so a
    // listener working in that home would map the project layer onto the user
    // file. Writing it would misreport which layer the hooks landed in.
    delete process.env.HARUYUKI_HOME;
    process.chdir(testHome);

    const response = await set("project", CONFIG);
    expect(response.success).toBe(false);
    expect(response.error).toContain("harness home");
    expect(storedHooks(userFile())).toBeUndefined();
    // Reading the same scope is an empty layer rather than a failure: there is
    // no project file of its own to read.
    expect((await get("project")).hooks).toEqual({});
  });

  test("no trusted working directory refuses the project layers with the reason", async () => {
    const original = process.cwd;
    process.cwd = () => {
      throw new Error("cwd is gone");
    };
    try {
      expect("error" in resolveListenerWorkingDirectory()).toBe(true);
      for (const scope of ["project", "project-local"] as const) {
        const response = await set(scope, CONFIG);
        expect(response.success).toBe(false);
        expect(response.error).toContain("no trusted working directory");
        expect(response.hooks).toEqual({});
      }
      // The user layer lives in the harness home and needs no working directory.
      expect((await set("user", CONFIG)).success).toBe(true);
    } finally {
      process.cwd = original;
    }
  });
});

describe("saving is configuration only", () => {
  test("a stored command hook is not executed by the save", async () => {
    const marker = join(testCwd, "hook-ran.txt");
    const connect = spyOn(Socket.prototype, "connect");
    const spawn = spyOn(Bun, "spawn");
    const fetchCalls = spyOn(globalThis, "fetch");
    try {
      const response = await set("user", {
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, "/")}','ran')"`,
              },
            ],
          },
        ],
      });
      expect(response.success).toBe(true);
      expect(existsSync(marker)).toBe(false);
      expect(spawn).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      expect(fetchCalls).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
      connect.mockRestore();
      fetchCalls.mockRestore();
    }
  });

  test("the handler imports no runner, no process and no network module at runtime", () => {
    const source = readFileSync(new URL("./hooks.ts", import.meta.url), "utf8");
    const valueImports = [
      ...source.matchAll(/import\s+(?!type\b)[^;]*?from\s+"([^"]+)"/g),
    ].map((match) => match[1]);
    for (const forbidden of [
      "@/hooks/executor",
      "@/hooks/index",
      "@/hooks/prompt-executor",
      "node:child_process",
      "node:net",
      "node:http",
      "node:https",
      "node:tls",
    ]) {
      expect(valueImports).not.toContain(forbidden);
    }
    // The engine's own writer is the only hooks module it may reach.
    expect(valueImports).toContain("@/hooks/writer");
  });
});

describe("handleHooksProtocolCommand", () => {
  test("dispatches this family and leaves other commands to the chain", async () => {
    const tasks: Array<() => Promise<void>> = [];
    const context = {
      socket,
      safeSocketSend: capture(),
      runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
        tasks.push(task);
      },
    };
    expect(handleHooksProtocolCommand({ type: "topic_list" }, context)).toBe(
      false,
    );
    expect(tasks).toEqual([]);

    sent = [];
    expect(
      handleHooksProtocolCommand(
        { type: "hooks_config_get", request_id: "req-1", scope: "user" },
        context,
      ),
    ).toBe(true);
    expect(tasks).toHaveLength(1);
    await tasks[0]?.();
    expect(sent.at(-1)).toMatchObject({
      type: "hooks_config_get_response",
      request_id: "req-1",
      success: true,
    });

    // A malformed configuration stays this family's frame.
    sent = [];
    expect(
      handleHooksProtocolCommand(
        {
          type: "hooks_config_set",
          request_id: "req-2",
          scope: "user",
          hooks: "nope",
        },
        context,
      ),
    ).toBe(true);
    expect(tasks).toHaveLength(2);
    await tasks[1]?.();
    expect(sent.at(-1)).toMatchObject({
      type: "hooks_config_set_response",
      request_id: "req-2",
      success: false,
    });

    // No scope at all is not this family's frame.
    expect(
      handleHooksProtocolCommand(
        { type: "hooks_config_get", request_id: "req-3" },
        context,
      ),
    ).toBe(false);
  });
});
