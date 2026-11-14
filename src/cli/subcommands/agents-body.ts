/**
 * `haruyuki agents create --body` support.
 *
 * The flag forwards a complete agent-create body — read from a file or stdin —
 * straight to the active backend instead of composing one from `--name`,
 * `--model`, `--personality`, `--description` and `--tags`. Those flags are
 * therefore mutually exclusive with `--body`: silently merging them into a
 * caller-supplied body would hide whichever side loses.
 *
 * Like the protocol `agent_create` path, the body is passed through
 * `prepareRawCreateAgentBodyForMemfs` before creation and the created agent's
 * memfs setting is hydrated afterwards. The local backend stamps the memfs tag
 * inside `createAgent()`, so without that hydration a body-created agent would
 * have no memory directory.
 *
 * Dependency injection follows `secret.ts`: real modules are the defaults, and
 * tests pass fakes so they never touch the filesystem, `~/.haruyuki` or the
 * network.
 */

import { readFile } from "node:fs/promises";
import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import {
  hydrateMemfsSettingFromAgent,
  prepareRawCreateAgentBodyForMemfs,
} from "@/agent/memory-filesystem";
import { type AgentCreateBody, getBackend } from "@/backend";
import { settingsManager } from "@/settings-manager";

type MemfsHydrationTarget = Pick<AgentState, "id" | "tags">;

/**
 * Flags that compose a create body themselves and therefore cannot be combined
 * with `--body`. `--pinned` is deliberately absent: it is CLI-level settings
 * state applied after creation, not a field of the agent body.
 */
export const BODY_EXCLUSIVE_OPTIONS = [
  "name",
  "model",
  "personality",
  "description",
  "tags",
] as const;

export type BodyExclusiveOption = (typeof BODY_EXCLUSIVE_OPTIONS)[number];

/** The stdin sentinel shared by `--body -` and `readCreateBody`. */
export const STDIN_BODY_SOURCE = "-";

export function findCreateBodyConflict(
  values: Record<string, unknown>,
): BodyExclusiveOption | undefined {
  return BODY_EXCLUSIVE_OPTIONS.find((option) => values[option] !== undefined);
}

/**
 * Reject `--body` combined with any flag that would silently be ignored.
 * Throws so the caller can print the message and exit 1.
 */
export function assertCreateBodyExclusivity(
  values: Record<string, unknown>,
): void {
  const conflict = findCreateBodyConflict(values);
  if (conflict) {
    throw new Error(`--body cannot be combined with --${conflict}`);
  }
}

export interface ReadCreateBodyDeps {
  /** Defaults to `process.stdin.isTTY === true`. */
  isStdinTTY?: () => boolean;
  /** Defaults to draining `process.stdin` to EOF. */
  readStdin?: () => Promise<string>;
}

function readProcessStdin(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

/**
 * Read a create body from `-` (stdin) or a file path and parse it.
 *
 * A TTY on stdin means nobody piped a body in. Waiting for EOF there would
 * hang the command forever, so fail with an actionable message instead.
 */
export async function readCreateBody(
  source: string,
  deps: ReadCreateBodyDeps = {},
): Promise<AgentCreateBody> {
  const text = await readCreateBodyText(source, deps);
  return parseCreateBodyText(text, source);
}

async function readCreateBodyText(
  source: string,
  deps: ReadCreateBodyDeps,
): Promise<string> {
  if (source === STDIN_BODY_SOURCE) {
    const isStdinTTY = deps.isStdinTTY ?? (() => process.stdin.isTTY === true);
    if (isStdinTTY()) {
      throw new Error(
        "--body - expects a JSON body on stdin; pipe one in, e.g. `cat body.json | haruyuki agents create --body -`",
      );
    }
    const readStdin = deps.readStdin ?? readProcessStdin;
    return await readStdin();
  }

  try {
    return await readFile(source, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read agent body from ${source}: ${message}`, {
      cause: error,
    });
  }
}

/**
 * Parse and validate the JSON body. Only a non-array object is a create body;
 * everything else is a readable error rather than a backend 400 later.
 */
export function parseCreateBodyText(
  text: string,
  source: string,
): AgentCreateBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in agent body from ${source}: ${message}`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Invalid agent body from ${source}: expected a JSON object, got ${describeJsonValue(parsed)}`,
    );
  }

  return parsed as AgentCreateBody;
}

function describeJsonValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export interface CreateAgentFromBodyOptions {
  /** Pin the created agent globally after creation (same as `--pinned`). */
  pinned?: boolean;
}

export interface CreateAgentFromBodyDeps {
  createAgent?: (body: AgentCreateBody) => Promise<MemfsHydrationTarget>;
  hydrateMemfs?: (agent: MemfsHydrationTarget) => Promise<boolean>;
  pinAgent?: (agentId: string) => void;
  prepareBody?: (body: AgentCreateBody) => Promise<AgentCreateBody>;
  retrieveAgent?: (agentId: string) => Promise<unknown>;
}

export interface CreateAgentFromBodyResult {
  agent: unknown;
  agentId: string;
  memfsEnabled: boolean;
  pinned: boolean;
}

/**
 * Create an agent from a complete body: memfs preparation, backend creation,
 * memfs hydration, optional pin, then re-fetch for output.
 */
export async function createAgentFromBody(
  rawBody: AgentCreateBody,
  options: CreateAgentFromBodyOptions = {},
  deps: CreateAgentFromBodyDeps = {},
): Promise<CreateAgentFromBodyResult> {
  const prepareBody =
    deps.prepareBody ??
    ((body: AgentCreateBody) => prepareRawCreateAgentBodyForMemfs(body));
  const createAgent =
    deps.createAgent ??
    ((body: AgentCreateBody) => getBackend().createAgent(body));
  const hydrateMemfs =
    deps.hydrateMemfs ??
    ((agent: MemfsHydrationTarget) => hydrateMemfsSettingFromAgent(agent));
  const pinAgent =
    deps.pinAgent ??
    ((agentId: string) => {
      settingsManager.pinAgent(agentId);
    });
  const retrieveAgent =
    deps.retrieveAgent ??
    ((agentId: string) => getBackend().retrieveAgent(agentId));

  // The backend must see the memfs markers, so preparation happens before
  // creation; this mirrors the protocol `agent_create` path.
  const body = await prepareBody(rawBody);
  const created = await createAgent(body);

  // The local backend stamps the memfs tag inside createAgent(), so hydrating
  // from the created agent records the per-agent setting exactly once.
  const memfsEnabled = await hydrateMemfs(created);

  // `--pinned` lives in CLI settings, not in the agent body, so this cannot
  // duplicate a body field. It runs after creation because it needs the id.
  const pinned = options.pinned === true;
  if (pinned) {
    pinAgent(created.id);
  }

  // Re-fetch through the active backend so the printed JSON matches the
  // flag-composed `agents create` output.
  const agent = await retrieveAgent(created.id);

  return { agent, agentId: created.id, memfsEnabled, pinned };
}

export interface RunCreateFromBodyDeps extends CreateAgentFromBodyDeps {
  initializeSettings?: () => Promise<void>;
  printError?: (message: string) => void;
  printJson?: (value: unknown) => void;
  readBody?: (source: string) => Promise<AgentCreateBody>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `agents create --body <file|-> [--pinned]`: the CLI-facing flow. Returns the
 * process exit code and never prints the body itself — only the agent the
 * backend returned.
 */
export async function runCreateFromBody(
  values: Record<string, unknown>,
  deps: RunCreateFromBodyDeps = {},
): Promise<number> {
  const initializeSettings =
    deps.initializeSettings ?? (() => settingsManager.initialize());
  const readBody =
    deps.readBody ?? ((source: string) => readCreateBody(source));
  const printJson =
    deps.printJson ??
    ((value: unknown) => {
      console.log(JSON.stringify(value, null, 2));
    });
  const printError =
    deps.printError ??
    ((message: string) => {
      console.error(message);
    });

  // Check exclusivity before touching settings so a bad invocation has no side
  // effects.
  try {
    assertCreateBodyExclusivity(values);
  } catch (error) {
    printError(errorMessage(error));
    return 1;
  }

  const source = typeof values.body === "string" ? values.body : "";
  if (source.length === 0) {
    printError("--body requires a JSON body, a file path, or - for stdin");
    return 1;
  }

  try {
    await initializeSettings();
    const body = await readBody(source);
    const result = await createAgentFromBody(
      body,
      { pinned: values.pinned === true },
      deps,
    );
    printJson(result.agent);
    return 0;
  } catch (error) {
    printError(errorMessage(error));
    return 1;
  }
}
