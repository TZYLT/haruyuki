import type WebSocket from "ws";
import {
  type HookCommand,
  type HookEvent,
  type HooksConfig,
  supportsPromptHooks,
} from "@/hooks/types";
import { saveHooksToLocation } from "@/hooks/writer";
import { settingsManager } from "@/settings-manager";
import type {
  HooksCommandHookWire,
  HooksConfigGetCommand,
  HooksConfigGetResponseMessage,
  HooksConfigSetCommand,
  HooksConfigSetResponseMessage,
  HooksConfigWire,
  HooksHookWire,
  HooksPromptHookWire,
} from "@/types/hooks-protocol";
import {
  classifyLayerError,
  HOOKS_SCOPE_MESSAGES,
  type HooksLayer,
  type HooksScope,
  type ListenerDirectory,
  parseHooksScope,
  probeHooksLayerFile,
  readHooksLayer,
  readStoredHooks,
  resolveHooksLayer,
  resolveListenerWorkingDirectory,
} from "@/websocket/listener/hooks-layer";
import {
  isHooksConfigGetCommand,
  isHooksConfigSetCommand,
} from "@/websocket/listener/hooks-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * Hooks configuration for app-server clients.
 *
 * The engine owns three stored layers and the TUI edits them in-process. This
 * module is the wire face of that pair of operations: read one layer, replace
 * it, answer the layer as stored.
 *
 * Two boundaries are deliberate:
 *
 * - **The request names a scope, never a path.** The engine resolves the layer
 *   from its own harness home and its own working directory (see
 *   {@link resolveHooksLayer}), so a client cannot aim a hook write at a
 *   directory it does not own.
 * - **Saving never runs a hook.** Nothing here imports the executor or a run
 *   entry point; consent to *run* hooks belongs to the host UI, and the engine
 *   neither assumes nor performs it. This command writes configuration facts.
 */

const TOOL_EVENT_KEYS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
] as const;
const SIMPLE_EVENT_KEYS = [
  "UserPromptSubmit",
  "Notification",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionStart",
  "SessionEnd",
] as const;

type ToolEventKey = (typeof TOOL_EVENT_KEYS)[number];
type SimpleEventKey = (typeof SIMPLE_EVENT_KEYS)[number];

const TOOL_EVENT_SET = new Set<string>(TOOL_EVENT_KEYS);
const SIMPLE_EVENT_SET = new Set<string>(SIMPLE_EVENT_KEYS);

const INVALID_CONFIG = "invalid_hooks_config";

/** Keys that would look like a client-chosen layer path; the wire has none. */
const PATH_FIELD_NAMES = [
  "working_directory",
  "workdir",
  "cwd",
  "path",
] as const;

/**
 * A request that carries a path is refused, not silently ignored.
 *
 * The engine resolves every layer from its own home and working directory, so a
 * path field can only be a client's mistaken belief that it chose the target. A
 * refusal says so; ignoring the field would leave the client writing the wrong
 * layer while believing otherwise.
 */
export function carriedPathField(value: unknown): string | null {
  if (!isRecord(value)) return null;
  for (const name of PATH_FIELD_NAMES) {
    if (name in value) return name;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function invalid(detail: string): { error: string } {
  return { error: `${INVALID_CONFIG}: ${detail}` };
}

function parseHook(
  value: unknown,
  where: string,
  event: string,
): { hook: HooksHookWire } | { error: string } {
  if (!isRecord(value)) return invalid(`${where}: expected an object`);
  const type = value.type;
  if (type !== "command" && type !== "prompt") {
    return invalid(`${where}: type must be command or prompt`);
  }
  const quiet = value.quiet;
  if (quiet !== undefined && typeof quiet !== "boolean") {
    return invalid(`${where}: quiet must be a boolean`);
  }
  const timeout = value.timeout;
  if (
    timeout !== undefined &&
    (!Number.isSafeInteger(timeout) || (timeout as number) <= 0)
  ) {
    return invalid(`${where}: timeout must be a positive integer`);
  }

  if (type === "prompt") {
    const prompt = value.prompt;
    if (typeof prompt !== "string" || prompt.length === 0) {
      return invalid(`${where}: a prompt hook needs a prompt`);
    }
    const model = value.model;
    if (model !== undefined && typeof model !== "string") {
      return invalid(`${where}: model must be a string`);
    }
    // The engine cannot evaluate a prompt hook on an event outside this set
    // (see `filterHooksForEvent`), so accepting one would store a hook that
    // never runs. Refuse instead of writing it.
    if (!supportsPromptHooks(event as HookEvent)) {
      return invalid(`${where}: prompt hooks are not supported on ${event}`);
    }
    const hook: HooksPromptHookWire = {
      type: "prompt",
      prompt,
      ...(model === undefined ? {} : { model }),
      ...(timeout === undefined ? {} : { timeout: timeout as number }),
      ...(quiet === undefined ? {} : { quiet }),
    };
    return { hook };
  }

  const command = value.command;
  if (typeof command !== "string" || command.length === 0) {
    return invalid(`${where}: a command hook needs a command`);
  }
  const hook: HooksCommandHookWire = {
    type: "command",
    command,
    ...(timeout === undefined ? {} : { timeout: timeout as number }),
    ...(quiet === undefined ? {} : { quiet }),
  };
  return { hook };
}

function parseMatcherHooks(
  value: unknown,
  where: string,
  event: string,
): { hooks: HooksHookWire[] } | { error: string } {
  if (!Array.isArray(value)) return invalid(`${where}: hooks must be an array`);
  const hooks: HooksHookWire[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const parsed = parseHook(value[index], `${where}.hooks[${index}]`, event);
    if ("error" in parsed) return parsed;
    hooks.push(parsed.hook);
  }
  return { hooks };
}

/**
 * Validate a whole layer and project it onto the engine's own type.
 *
 * Unknown event keys are refused rather than ignored: a client that sends
 * `PreTooluse` must learn it was dropped, not discover later that its hook never
 * fires. Entries keep their order; duplicate matcher patterns inside one tool
 * event are refused because the engine would run every one of them.
 */
export function parseHooksConfig(
  value: unknown,
): { config: HooksConfig } | { error: string } {
  if (!isRecord(value)) {
    return invalid("hooks must be an object");
  }
  const config: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "disabled") {
      if (typeof entry !== "boolean") {
        return invalid("hooks.disabled must be a boolean");
      }
      config.disabled = entry;
      continue;
    }
    if (TOOL_EVENT_SET.has(key)) {
      if (!Array.isArray(entry)) {
        return invalid(`hooks.${key}: expected an array of matchers`);
      }
      const seen = new Set<string>();
      const matchers: Array<{ matcher: string; hooks: HooksHookWire[] }> = [];
      for (let index = 0; index < entry.length; index += 1) {
        const where = `hooks.${key}[${index}]`;
        const matcherEntry = entry[index];
        if (!isRecord(matcherEntry)) {
          return invalid(`${where}: expected an object`);
        }
        const matcher = matcherEntry.matcher;
        if (typeof matcher !== "string") {
          return invalid(`${where}: matcher must be a string`);
        }
        if (seen.has(matcher)) {
          return invalid(
            `${where}: matcher ${JSON.stringify(matcher)} appears twice in ${key}; every matching entry would run`,
          );
        }
        seen.add(matcher);
        const parsed = parseMatcherHooks(matcherEntry.hooks, where, key);
        if ("error" in parsed) return parsed;
        matchers.push({ matcher, hooks: parsed.hooks });
      }
      config[key] = matchers;
      continue;
    }
    if (SIMPLE_EVENT_SET.has(key)) {
      if (!Array.isArray(entry)) {
        return invalid(`hooks.${key}: expected an array of matchers`);
      }
      const matchers: Array<{ hooks: HooksHookWire[] }> = [];
      for (let index = 0; index < entry.length; index += 1) {
        const where = `hooks.${key}[${index}]`;
        const matcherEntry = entry[index];
        if (!isRecord(matcherEntry)) {
          return invalid(`${where}: expected an object`);
        }
        if ("matcher" in matcherEntry) {
          return invalid(`${where}: ${key} has no matcher pattern`);
        }
        const parsed = parseMatcherHooks(matcherEntry.hooks, where, key);
        if ("error" in parsed) return parsed;
        matchers.push({ hooks: parsed.hooks });
      }
      config[key] = matchers;
      continue;
    }
    return invalid(`hooks.${key} is not a hook event`);
  }
  return { config: config as HooksConfig };
}

function toHookWire(hook: HookCommand): HooksHookWire {
  if (hook.type === "prompt") {
    return {
      type: "prompt",
      prompt: hook.prompt,
      ...(hook.model === undefined ? {} : { model: hook.model }),
      ...(hook.timeout === undefined ? {} : { timeout: hook.timeout }),
      ...(hook.quiet === undefined ? {} : { quiet: hook.quiet }),
    };
  }
  return {
    type: "command",
    command: hook.command,
    ...(hook.timeout === undefined ? {} : { timeout: hook.timeout }),
    ...(hook.quiet === undefined ? {} : { quiet: hook.quiet }),
  };
}

/** Project a stored layer onto the wire shape. */
export function toHooksConfigWire(config: HooksConfig): HooksConfigWire {
  const wire: HooksConfigWire = {};
  if (typeof config.disabled === "boolean") wire.disabled = config.disabled;
  for (const event of TOOL_EVENT_KEYS) {
    const matchers = config[event];
    if (matchers === undefined) continue;
    (wire as Record<ToolEventKey, unknown>)[event] = matchers.map((entry) => ({
      matcher: entry.matcher,
      hooks: entry.hooks.map(toHookWire),
    }));
  }
  for (const event of SIMPLE_EVENT_KEYS) {
    const matchers = config[event];
    if (matchers === undefined) continue;
    (wire as Record<SimpleEventKey, unknown>)[event] = matchers.map(
      (entry) => ({
        hooks: entry.hooks.map(toHookWire),
      }),
    );
  }
  return wire;
}

/** Field order independent JSON, for comparing a written layer with its file. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export type HooksConfigDependencies = {
  /** The listener's own working directory, or why it has none. */
  resolveWorkingDirectory: () => ListenerDirectory;
  /** The file a scope addresses, or why it cannot be addressed. */
  resolveLayer: (scope: HooksScope, cwd: string) => HooksLayer;
  /** Throw when the layer file cannot take a write. */
  probe: (layer: { path: string; label: string }) => void;
  /** Read one layer through the engine's loader. */
  read: (scope: HooksScope, cwd: string) => Promise<HooksConfig>;
  /** Write one layer through the engine's writer. */
  save: (hooks: HooksConfig, scope: HooksScope, cwd: string) => void;
  /** Persist pending settings writes. */
  flush: () => Promise<void>;
  /** The layer's hooks section as stored on disk. */
  readStored: (path: string) => HooksConfig | null;
};

export const DEFAULT_HOOKS_DEPENDENCIES: HooksConfigDependencies = {
  resolveWorkingDirectory: resolveListenerWorkingDirectory,
  resolveLayer: resolveHooksLayer,
  probe: probeHooksLayerFile,
  read: readHooksLayer,
  save: (hooks, scope, cwd) => {
    saveHooksToLocation(hooks, scope, cwd);
  },
  flush: () => settingsManager.flush(),
  readStored: readStoredHooks,
};

export type HooksProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

type HooksSend = (payload: unknown) => boolean;

function createHooksSend(
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): HooksSend {
  return (payload) =>
    safeSocketSend(
      socket,
      payload,
      "listener_hooks_send_failed",
      "listener_hooks_protocol",
    );
}

async function readLayerOrEmpty(
  scope: HooksScope,
  cwd: string,
  deps: HooksConfigDependencies,
): Promise<HooksConfigWire> {
  try {
    return toHooksConfigWire(await deps.read(scope, cwd));
  } catch {
    return {};
  }
}

/** The trusted working directory a project-layer request needs. */
function projectDirectory(
  scope: HooksScope,
  deps: HooksConfigDependencies,
): { cwd: string } | { error: string } {
  if (scope === "user") return { cwd: "" };
  return deps.resolveWorkingDirectory();
}

export async function handleHooksConfigGetCommand(
  command: HooksConfigGetCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: HooksConfigDependencies = DEFAULT_HOOKS_DEPENDENCIES,
): Promise<void> {
  const send = createHooksSend(socket, safeSocketSend);
  const requestScope: string = command.scope;
  const scope = parseHooksScope(command.scope);
  if (!scope) {
    const response: HooksConfigGetResponseMessage = {
      type: "hooks_config_get_response",
      request_id: command.request_id,
      success: false,
      scope: requestScope,
      hooks: {},
      error: HOOKS_SCOPE_MESSAGES.invalidScope,
    };
    send(response);
    return;
  }
  const pathField = carriedPathField(command as unknown);
  if (pathField !== null) {
    const response: HooksConfigGetResponseMessage = {
      type: "hooks_config_get_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: {},
      error: `invalid_hooks_request: this command takes a scope, not a path (${pathField})`,
    };
    send(response);
    return;
  }
  const directory = projectDirectory(scope, deps);
  if ("error" in directory) {
    const response: HooksConfigGetResponseMessage = {
      type: "hooks_config_get_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: {},
      error: directory.error,
    };
    send(response);
    return;
  }
  try {
    const hooks = await deps.read(scope, directory.cwd);
    const response: HooksConfigGetResponseMessage = {
      type: "hooks_config_get_response",
      request_id: command.request_id,
      success: true,
      scope,
      hooks: toHooksConfigWire(hooks),
    };
    send(response);
  } catch (error) {
    const response: HooksConfigGetResponseMessage = {
      type: "hooks_config_get_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: {},
      error: `${HOOKS_SCOPE_MESSAGES.notLoaded}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
    send(response);
  }
}

function unwritableError(error: unknown, label: string): string {
  const failure = classifyLayerError(error);
  const detail = error instanceof Error ? error.message : String(error);
  if (detail.startsWith("hooks_config_unwritable:")) return detail;
  return `hooks_config_unwritable: the ${label} layer is not writable (${failure}): ${detail}`;
}

export async function handleHooksConfigSetCommand(
  command: HooksConfigSetCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  deps: HooksConfigDependencies = DEFAULT_HOOKS_DEPENDENCIES,
): Promise<void> {
  const send = createHooksSend(socket, safeSocketSend);
  const requestScope: string = command.scope;
  const scope = parseHooksScope(command.scope);
  if (!scope) {
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope: requestScope,
      hooks: {},
      error: HOOKS_SCOPE_MESSAGES.invalidScope,
    };
    send(response);
    return;
  }

  const pathField = carriedPathField(command as unknown);
  if (pathField !== null) {
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: {},
      error: `invalid_hooks_request: this command takes a scope, not a path (${pathField})`,
    };
    send(response);
    return;
  }

  const parsed = parseHooksConfig(command.hooks);
  if ("error" in parsed) {
    // Nothing is read or written for a refused shape: the layer on disk and in
    // memory is already the previous one, which is what the reply carries.
    const directory = projectDirectory(scope, deps);
    const hooks =
      "error" in directory
        ? {}
        : await readLayerOrEmpty(scope, directory.cwd, deps);
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks,
      error: parsed.error,
    };
    send(response);
    return;
  }

  const directory = projectDirectory(scope, deps);
  if ("error" in directory) {
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: {},
      error: directory.error,
    };
    send(response);
    return;
  }
  const layer = deps.resolveLayer(scope, directory.cwd);
  if ("error" in layer) {
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: await readLayerOrEmpty(scope, directory.cwd, deps),
      error: layer.error,
    };
    send(response);
    return;
  }

  // Refuse before touching the writer: a read-only or unusable layer must not
  // be partially rewritten, and the reply has to name what is wrong.
  try {
    deps.probe(layer);
  } catch (error) {
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: await readLayerOrEmpty(scope, directory.cwd, deps),
      error: unwritableError(error, layer.label),
    };
    send(response);
    return;
  }

  try {
    deps.save(parsed.config, scope, directory.cwd);
    await deps.flush();
  } catch (error) {
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: await readLayerOrEmpty(scope, directory.cwd, deps),
      error: unwritableError(error, layer.label),
    };
    send(response);
    return;
  }

  // The settings manager persists project layers asynchronously and swallows a
  // failed write, so the promise resolving is not proof. Compare the file.
  let stored: HooksConfig | null | undefined;
  try {
    stored = deps.readStored(layer.path);
  } catch (error) {
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: {},
      error: `hooks_config_unwritable: the ${layer.label} layer could not be read back (${classifyLayerError(
        error,
      )}): ${error instanceof Error ? error.message : String(error)}`,
    };
    send(response);
    return;
  }
  if (canonicalJson(stored) !== canonicalJson(parsed.config)) {
    const response: HooksConfigSetResponseMessage = {
      type: "hooks_config_set_response",
      request_id: command.request_id,
      success: false,
      scope,
      hooks: stored === null ? {} : toHooksConfigWire(stored),
      error: `hooks_config_unwritable: the ${layer.label} layer did not persist (stored content differs from the request)`,
    };
    send(response);
    return;
  }

  const response: HooksConfigSetResponseMessage = {
    type: "hooks_config_set_response",
    request_id: command.request_id,
    success: true,
    scope,
    hooks: await readLayerOrEmpty(scope, directory.cwd, deps),
  };
  send(response);
}

/**
 * Dispatch the hooks configuration family. Returns `false` for every other
 * command so the listener's chain can offer it to the next family.
 */
export function handleHooksProtocolCommand(
  parsed: unknown,
  context: HooksProtocolCommandContext,
): boolean {
  const { socket, safeSocketSend, runDetachedListenerTask } = context;
  if (isHooksConfigGetCommand(parsed)) {
    const command = parsed;
    runDetachedListenerTask("hooks_config_get_command", async () => {
      await handleHooksConfigGetCommand(command, socket, safeSocketSend);
    });
    return true;
  }
  if (isHooksConfigSetCommand(parsed)) {
    const command = parsed;
    runDetachedListenerTask("hooks_config_set_command", async () => {
      await handleHooksConfigSetCommand(command, socket, safeSocketSend);
    });
    return true;
  }
  return false;
}
