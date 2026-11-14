/**
 * One OpenCode worker session: create, resume, steer and stop. The D-09a1
 * server is injected, progress hooks use D-05b's `{ id, name, input }` shape,
 * and interactive permission/question requests fail the turn instead of
 * waiting for a human.
 */

import type { SubagentResult } from "@/agent/subagents";
import type {
  ExternalToolCall,
  ExternalWorkerListeners,
} from "./external-tool-call";
import { type OpenCodeEvent, OpenCodeServer } from "./opencode-server";

const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;
const IDLE_TIMEOUT_MS = 5 * 60_000;
const DEPTH_ENV = "HARUYUKI_SUBAGENT_DEPTH";

/** Structural slice of `OpenCodeServer`, so tests can inject a fake. */
export type OpenCodeSessionServer = Pick<
  OpenCodeServer,
  "connect" | "request" | "events" | "setDirectory" | "close"
>;

export interface OpenCodeSessionDeps {
  createServer?: (cwd: string, env: NodeJS.ProcessEnv) => OpenCodeSessionServer;
  env?: NodeJS.ProcessEnv;
}

export interface OpenCodeTurnOptions {
  prompt: string;
  parentAgentId: string;
  cwd: string;
  /** `provider/model`; omitted means OpenCode's configured default. */
  model?: string;
  /** Merged into OpenCode's system prompt. */
  mcpReminder?: string;
  signal?: AbortSignal;
  resumeSessionId?: string;
  onStarted?: (sessionId: string) => void;
  listeners?: ExternalWorkerListeners;
  /** Shorthand for `listeners.onToolCall`; the explicit hook wins. */
  onToolCall?: (call: ExternalToolCall) => void;
}

/** Read-only view of a live session, for lifecycle callers such as D-09b. */
export interface OpenCodeSessionStatus {
  sessionId: string;
  agentId: string;
  busy: boolean;
  model?: string;
}

export interface OpenCodeMessageReceipt {
  mode: "steered" | "new_turn";
  sessionId: string;
  completion?: Promise<SubagentResult>;
  interrupt?: () => Promise<void>;
}

interface OpenCodeReply {
  info: {
    role: string;
    modelID?: string;
    providerID?: string;
    error?: { name: string; data?: { message?: string } };
  };
  parts: Array<{ type: string; text?: string }>;
}

interface Turn {
  completion: Promise<SubagentResult>;
  resolve: (result: SubagentResult) => void;
  startedAt: number;
  generation: number;
  onToolCall?: (call: ExternalToolCall) => void;
  seen: Set<string>;
}

interface Session {
  id: string;
  server: OpenCodeSessionServer;
  model?: { providerID: string; modelID: string };
  mcpReminder?: string;
  lock: Promise<void>;
  active?: Turn;
  idleTimer?: ReturnType<typeof setTimeout>;
  stopping?: Promise<void>;
}

const sessions = new Map<string, Session>();
const creations = new Map<string, Promise<Session>>();

export function parseOpenCodeModel(
  model?: string,
): { providerID: string; modelID: string } | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1)
    throw new Error("OpenCode model must be provider/model or omitted");
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withLock<T>(session: Session, work: () => Promise<T>): Promise<T> {
  const result = session.lock.then(work);
  session.lock = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function dispose(session: Session, error?: string): Promise<void> {
  if (session.stopping) return session.stopping;
  clearTimeout(session.idleTimer);
  sessions.delete(session.id);
  // A failed close still means the session is gone; never reject a stop.
  session.stopping = session.server
    .close()
    .catch(() => undefined)
    .then(() => {
      if (session.active)
        finish(session, session.active, {
          success: false,
          report: "",
          error: error ?? "OpenCode session stopped",
        });
    });
  return session.stopping;
}

function finish(
  session: Session,
  turn: Turn,
  result: Pick<SubagentResult, "success" | "report" | "error" | "model">,
): void {
  if (session.active !== turn) return;
  session.active = undefined;
  if (!session.stopping) {
    session.idleTimer = setTimeout(
      () => void dispose(session),
      IDLE_TIMEOUT_MS,
    );
    session.idleTimer.unref?.();
  }
  turn.resolve({
    agentId: `opencode_${session.id}`,
    runtimeSessionId: session.id,
    durationMs: Date.now() - turn.startedAt,
    ...result,
  });
}

function handleEvent(session: Session, event: OpenCodeEvent): void {
  const turn = session.active;
  const part = event.properties.part;
  if (!turn || (event.properties.sessionID ?? part?.sessionID) !== session.id)
    return;
  if (event.type === "permission.asked" || event.type === "question.asked") {
    const kind =
      event.type === "permission.asked" ? "permission approval" : "input";
    // Never approve for the user or leave a worker waiting on a prompt.
    void dispose(
      session,
      `OpenCode requires interactive ${kind}; resume in OpenCode or configure a noninteractive task`,
    );
    return;
  }
  if (
    event.type !== "message.part.updated" ||
    part?.type !== "tool" ||
    !part.callID ||
    !part.tool ||
    part.state?.status === "pending" ||
    turn.seen.has(part.callID)
  )
    return;
  turn.seen.add(part.callID);
  try {
    turn.onToolCall?.({
      id: part.callID,
      name: part.tool,
      input: part.state?.input,
    });
  } catch {
    // Progress display must not take down the turn.
  }
}

async function createSession(
  options: OpenCodeTurnOptions,
  deps: OpenCodeSessionDeps,
): Promise<Session> {
  const model = parseOpenCodeModel(options.model);
  const env = deps.env ?? process.env;
  const depth = Number(env[DEPTH_ENV] ?? 0);
  const createServer =
    deps.createServer ??
    ((cwd: string, childEnv: NodeJS.ProcessEnv) =>
      new OpenCodeServer(cwd, childEnv));
  const server = createServer(options.cwd, {
    ...env,
    AGENT_ID: options.parentAgentId,
    HARUYUKI_AGENT_ID: options.parentAgentId,
    HARUYUKI_PARENT_AGENT_ID: options.parentAgentId,
    HARUYUKI_CODE_AGENT_ROLE: "subagent",
    [DEPTH_ENV]: String((Number.isFinite(depth) ? depth : 0) + 1),
  });
  const abort = () =>
    void server
      .close(new Error("OpenCode startup cancelled"))
      .catch(() => undefined);
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    await server.connect(options.signal);
    const info = await server.request<{ id: string; directory: string }>(
      options.resumeSessionId
        ? `/session/${options.resumeSessionId}`
        : "/session",
      options.resumeSessionId ? undefined : {},
    );
    if (!SESSION_ID_PATTERN.test(info.id))
      throw new Error("OpenCode returned an invalid session ID");
    server.setDirectory(info.directory);
    const session: Session = {
      id: info.id,
      server,
      model,
      mcpReminder: options.mcpReminder,
      lock: Promise.resolve(),
    };
    // Subscribe before submitting a prompt so fast tool calls stay visible.
    const stream = await server.events((event) => handleEvent(session, event));
    sessions.set(session.id, session);
    void stream.completion.catch((error) =>
      dispose(session, errorMessage(error)),
    );
    return session;
  } catch (error) {
    await server.close().catch(() => undefined);
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

async function getSession(
  options: OpenCodeTurnOptions,
  deps: OpenCodeSessionDeps,
): Promise<Session> {
  const id = options.resumeSessionId;
  if (!id) return createSession(options, deps);
  if (!SESSION_ID_PATTERN.test(id))
    throw new Error(`Invalid OpenCode session ID: ${id}`);
  const loaded = sessions.get(id);
  if (loaded) return loaded;
  const pending = creations.get(id);
  if (pending) return pending;
  const creation = createSession(options, deps).finally(() =>
    creations.delete(id),
  );
  creations.set(id, creation);
  return creation;
}

function submit(session: Session, turn: Turn, prompt: string): void {
  const generation = ++turn.generation;
  const stale = () => session.stopping || turn.generation !== generation;
  void session.server
    .request<OpenCodeReply>(
      `/session/${session.id}/message`,
      {
        parts: [{ type: "text", text: prompt }],
        ...(session.model ? { model: session.model } : {}),
        ...(session.mcpReminder ? { system: session.mcpReminder } : {}),
      },
      true,
    )
    .then(
      (reply) =>
        withLock(session, async () => {
          if (stale()) return;
          if (reply.info.role !== "assistant")
            throw new Error("OpenCode returned no assistant result");
          const error = reply.info.error;
          finish(session, turn, {
            success: !error,
            error: error ? (error.data?.message ?? error.name) : undefined,
            report: reply.parts
              .filter((part) => part.type === "text")
              .map((part) => part.text ?? "")
              .join("\n"),
            model:
              reply.info.providerID && reply.info.modelID
                ? `${reply.info.providerID}/${reply.info.modelID}`
                : undefined,
          });
        }),
      (error) =>
        withLock(session, async () => {
          if (!stale())
            finish(session, turn, {
              success: false,
              report: "",
              error: errorMessage(error),
            });
        }),
    )
    .catch((error) => dispose(session, errorMessage(error)));
}

function start(session: Session, options: OpenCodeTurnOptions): Turn {
  options.signal?.throwIfAborted();
  if (session.stopping) throw new Error("OpenCode session is stopping");
  if (session.active)
    throw new Error("OpenCode session already has an active turn");
  clearTimeout(session.idleTimer);
  let resolve!: Turn["resolve"];
  const completion = new Promise<SubagentResult>((done) => {
    resolve = done;
  });
  const turn: Turn = {
    completion,
    resolve,
    startedAt: Date.now(),
    generation: 0,
    onToolCall: options.onToolCall ?? options.listeners?.onToolCall,
    seen: new Set(),
  };
  session.active = turn;
  submit(session, turn, options.prompt);
  options.onStarted?.(session.id);
  return turn;
}

export async function runOpenCodeTurn(
  options: OpenCodeTurnOptions,
  deps: OpenCodeSessionDeps = {},
): Promise<SubagentResult> {
  let session: Session | undefined;
  const abort = () => {
    if (session) void dispose(session, "OpenCode turn cancelled");
  };
  try {
    options.signal?.throwIfAborted();
    session = await getSession(options, deps);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const current = session;
    const turn = await withLock(current, async () => start(current, options));
    return await turn.completion;
  } catch (error) {
    if (session) await dispose(session, errorMessage(error));
    return {
      agentId: options.resumeSessionId
        ? `opencode_${options.resumeSessionId}`
        : options.parentAgentId,
      runtimeSessionId: options.resumeSessionId,
      model: options.model,
      report: "",
      success: false,
      error: errorMessage(error),
    };
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

export async function sendOpenCodeMessage(
  options: Omit<OpenCodeTurnOptions, "resumeSessionId"> & { sessionId: string },
  deps: OpenCodeSessionDeps = {},
): Promise<OpenCodeMessageReceipt> {
  options.signal?.throwIfAborted();
  const session = await getSession(
    { ...options, resumeSessionId: options.sessionId },
    deps,
  );
  return withLock(session, async () => {
    options.signal?.throwIfAborted();
    const active = session.active;
    if (active) {
      // Ignore the aborted request's reply; the replacement owns this turn.
      active.generation++;
      try {
        await session.server.request(`/session/${session.id}/abort`, {});
        submit(session, active, options.prompt);
      } catch (error) {
        await dispose(session, errorMessage(error));
        throw error;
      }
      return { mode: "steered", sessionId: session.id } as const;
    }
    const turn = start(session, { ...options, signal: undefined });
    return {
      mode: "new_turn",
      sessionId: session.id,
      completion: turn.completion,
      interrupt: async () => {
        if (session.active === turn)
          await dispose(session, "OpenCode turn cancelled");
      },
    };
  });
}

export async function closeOpenCodeSessions(): Promise<void> {
  for (const creation of creations.values())
    await creation.catch(() => undefined);
  await Promise.all([...sessions.values()].map((session) => dispose(session)));
}

export function getOpenCodeSession(
  sessionId: string,
): OpenCodeSessionStatus | undefined {
  const session = sessions.get(sessionId);
  if (!session) return undefined;
  return {
    sessionId: session.id,
    agentId: `opencode_${session.id}`,
    busy: Boolean(session.active),
    model: session.model
      ? `${session.model.providerID}/${session.model.modelID}`
      : undefined,
  };
}

export function getOpenCodeSessionIds(): string[] {
  return [...sessions.keys()];
}
