/**
 * Shared types and socket plumbing for {@link AppServerClient}.
 *
 * Split out of `app-server-client.ts` so the entry module keeps room for the
 * per-command helper methods (the package's `./app-server-client` subpath stays
 * the only public surface; this module is re-exported whole).
 */
import type {
  ExternalToolCallRequestMessage,
  ExternalToolCallResult,
  WsProtocolCommand,
  WsProtocolMessage,
} from "./types/app-server-protocol";

export type AppServerChannel = "control" | "stream";

export type AppServerRawCommand = Record<string, unknown> & {
  type: string;
  request_id?: string;
};

export type AppServerRawResponse = Record<string, unknown> & {
  type: string;
  request_id?: string;
};

export type AppServerSendCommand = WsProtocolCommand | AppServerRawCommand;

/** Receives every parsed protocol frame from the app-server WebSocket. */
export type AppServerMessageHandler = (
  message: WsProtocolMessage,
  channel: AppServerChannel,
) => void;

/** Called synchronously before a typed or raw command is written to the socket. */
export type AppServerSendHandler = (command: AppServerSendCommand) => void;

export interface AppServerDisconnectEvent {
  channel: AppServerChannel;
  event: unknown;
}

/** Called once when the WebSocket closes before client.close(). */
export type AppServerDisconnectHandler = (
  disconnect: AppServerDisconnectEvent,
) => void;

export type AppServerExternalToolCallHandler = (
  request: ExternalToolCallRequestMessage,
) => Promise<ExternalToolCallResult> | ExternalToolCallResult;

export type AppServerSocketListener = (
  event: unknown,
  ...args: unknown[]
) => void;

export interface AppServerSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener?(type: string, listener: AppServerSocketListener): void;
  removeEventListener?(type: string, listener: AppServerSocketListener): void;
  on?(type: string, listener: AppServerSocketListener): void;
  off?(type: string, listener: AppServerSocketListener): void;
  once?(type: string, listener: AppServerSocketListener): void;
}

export interface AppServerSocketOptions {
  headers?: Record<string, string>;
}

export type AppServerSocketConstructor = new (
  url: string,
  options?: AppServerSocketOptions,
) => AppServerSocketLike;

export interface AppServerClientOptions {
  /** Base app-server URL, e.g. ws://127.0.0.1:4500 or http://127.0.0.1:4500. */
  url: string;
  /** Optional capability token sent as Authorization: Bearer <token>; requires a WebSocket implementation with header support. */
  authToken?: string;
  /** Optional WebSocket constructor for Node/tests. Browsers use globalThis.WebSocket. */
  WebSocket?: AppServerSocketConstructor;
  /** Default timeout for request_id-correlated control requests. */
  requestTimeoutMs?: number;
}

export interface AppServerRequestOptions<TMessage extends WsProtocolMessage> {
  timeoutMs?: number;
  predicate?: (message: WsProtocolMessage) => message is TMessage;
}

export type AppServerRequestCommand = Extract<
  WsProtocolCommand,
  { request_id?: string }
>;

/**
 * Distributive form of a protocol command with an optional request id.
 *
 * `Omit<Union, "request_id">` is not distributive (it keeps only keys common to
 * every member), so the additive command families spell this type once and the
 * per-domain wrappers stay terse.
 */
export type AppServerCommandBody = {
  [TType in WsProtocolCommand["type"]]: Omit<
    Extract<WsProtocolCommand, { type: TType }>,
    "request_id"
  > & { request_id?: string };
}[WsProtocolCommand["type"]];

/**
 * Command body accepted by the additive family wrappers: the wrapper adds the
 * discriminant and derives the request id, so callers pass only the payload.
 */
export type AppServerFamilyCommandBody<T extends { type: string }> = Omit<
  T,
  "type" | "request_id"
> & {
  request_id?: string;
};

/** Family-wrapper options; `requestCommand` derives the response predicate. */
export type AppServerFamilyCommandOptions<T extends WsProtocolMessage> = Omit<
  AppServerRequestOptions<T>,
  "predicate"
>;

export type AppServerRequestCommandWithId = AppServerRequestCommand & {
  request_id: string;
};

export type AppServerRequestBody = Record<string, unknown> & {
  request_id?: string;
};

export interface AppServerRawRequestOptions<
  TResponse extends AppServerRawResponse,
> {
  timeoutMs?: number;
  predicate: (message: unknown) => message is TResponse;
}

export type PendingRequest = {
  resolve: (message: WsProtocolMessage) => void;
  reject: (error: Error) => void;
  predicate?: (message: WsProtocolMessage) => boolean;
  timeout: ReturnType<typeof setTimeout>;
};

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const WEBSOCKET_OPEN_STATE = 1;
const WEBSOCKET_CONNECTING_STATE = 0;

export function getGlobalWebSocket(): AppServerSocketConstructor | undefined {
  return (globalThis as { WebSocket?: AppServerSocketConstructor }).WebSocket;
}

function normalizeBaseUrl(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Unsupported app-server URL protocol: ${parsed.protocol}`);
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    parsed.pathname = "/ws";
  }
  return parsed;
}

export function resolveAppServerUrl(url: string): string {
  const parsed = normalizeBaseUrl(url);
  parsed.searchParams.delete("channel");
  return parsed.toString();
}

/**
 * @deprecated App-server uses one bidirectional WebSocket. Both historical
 * channel names resolve to that same socket URL.
 */
export function resolveAppServerChannelUrl(
  url: string,
  _channel: AppServerChannel,
): string {
  return resolveAppServerUrl(url);
}

export function attachSocketListener(
  socket: AppServerSocketLike,
  type: string,
  listener: AppServerSocketListener,
): () => void {
  if (socket.addEventListener && socket.removeEventListener) {
    socket.addEventListener(type, listener);
    return () => socket.removeEventListener?.(type, listener);
  }

  if (socket.on) {
    socket.on(type, listener);
    return () => socket.off?.(type, listener);
  }

  throw new Error("WebSocket implementation does not support event listeners");
}

function onceSocketEvent(
  socket: AppServerSocketLike,
  type: string,
  listener: (event: unknown) => void,
): () => void {
  // Prefer a detachable `on`/`off` pair over `once`. `ws` implements `once`
  // through its EventTarget shim, and under Bun that shim raises
  // `ERR_UNHANDLED_ERROR` for an `error` listener registered with
  // `{ once: true }` — the error is delivered, the listener removes itself, and
  // the shim then treats the event as unhandled and throws from a later tick. A
  // manual one-shot does the same job with no runtime-specific behaviour.
  if (socket.on) {
    const wrapped = (event: unknown) => {
      socket.off?.(type, wrapped);
      listener(event);
    };
    socket.on(type, wrapped);
    return () => socket.off?.(type, wrapped);
  }
  if (socket.addEventListener && socket.removeEventListener) {
    const wrapped = (event: unknown) => {
      socket.removeEventListener?.(type, wrapped);
      listener(event);
    };
    socket.addEventListener(type, wrapped);
    return () => socket.removeEventListener?.(type, wrapped);
  }
  if (socket.once) {
    socket.once(type, listener);
    return () => socket.off?.(type, listener);
  }

  let detach = () => {};
  detach = attachSocketListener(socket, type, (event) => {
    detach();
    listener(event);
  });
  return detach;
}

/** Upper bound on the rejection body captured before failing an open. */
const MAX_UNEXPECTED_RESPONSE_BYTES = 2 * 1024;
/** How long to wait for the rejection body before reporting what arrived. */
const UNEXPECTED_RESPONSE_TIMEOUT_MS = 1_000;

interface UpgradeResponseLike {
  statusCode?: number;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

interface UpgradeRequestLike {
  abort?: () => void;
}

/**
 * Renders a socket error for a human. A DOM-shaped `ErrorEvent` (Bun delivers
 * one, and `ws` does under Bun) stringifies to `[object ErrorEvent]`, which
 * discards the only useful part; unwrap `message`/`error` instead so the
 * failure still names what went wrong.
 */
function describeSocketError(event: unknown): string {
  if (typeof event === "string") return event;
  const record = (event ?? {}) as {
    message?: unknown;
    error?: unknown;
    type?: unknown;
  };
  const inner = record.error ?? record.message;
  if (typeof inner === "string" && inner.length > 0) return inner;
  if (inner instanceof Error && inner.message) return inner.message;
  if (event instanceof Error) return event.message;
  return String(event);
}

function unexpectedResponseError(statusCode: number, body: string): Error {
  return new Error(
    `App-server WebSocket failed to open: HTTP ${statusCode}: ${body}`,
  );
}

/**
 * Register a non-DOM socket event such as `unexpected-response`.
 *
 * `ws` exposes `addEventListener` but silently ignores every type outside
 * open/message/error/close, so its EventEmitter surface must be preferred when
 * available.
 */
function attachNonDomSocketListener(
  socket: AppServerSocketLike,
  type: string,
  listener: AppServerSocketListener,
): () => void {
  if (socket.on) {
    socket.on(type, listener);
    return () => socket.off?.(type, listener);
  }
  return attachSocketListener(socket, type, listener);
}

/**
 * Close a socket whose upgrade never opened.
 *
 * `ws` leaves a socket with a handled `unexpected-response` in CONNECTING, and
 * closing a CONNECTING socket emits an `error`. Consume that error and the
 * close event with one-shot sinks so a later `client.close()` cannot raise an
 * unhandled error and no temporary listener outlives the socket.
 */
function closeRejectedSocket(socket: AppServerSocketLike): void {
  if (socket.readyState !== WEBSOCKET_CONNECTING_STATE) return;
  let detachError = () => {};
  const detachClose = onceSocketEvent(socket, "close", () => {
    detachError();
  });
  detachError = onceSocketEvent(socket, "error", () => {
    detachClose();
  });
  try {
    socket.close();
  } catch {
    detachError();
    detachClose();
  }
}

export function waitForSocketOpen(socket: AppServerSocketLike): Promise<void> {
  if (socket.readyState === WEBSOCKET_OPEN_STATE) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const detachers: Array<() => void> = [];
    let settled = false;
    let rejectionTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (rejectionTimer !== undefined) {
        clearTimeout(rejectionTimer);
        rejectionTimer = undefined;
      }
      for (const detach of detachers.splice(0)) detach();
    };
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    detachers.push(
      onceSocketEvent(socket, "open", () => settle()),
      onceSocketEvent(socket, "error", (event) =>
        settle(
          new Error(
            `App-server WebSocket failed to open: ${describeSocketError(event)}`,
          ),
        ),
      ),
      // A server may close a pending upgrade without an `error` or a
      // rejection response; settle instead of leaving `connect()` pending.
      attachSocketListener(socket, "close", () =>
        settle(
          new Error(
            "App-server WebSocket failed to open: connection closed before open",
          ),
        ),
      ),
      attachNonDomSocketListener(socket, "unexpected-response", (...args) => {
        const request = args[0] as UpgradeRequestLike | undefined;
        const response = args[1] as UpgradeResponseLike | undefined;
        const statusCode =
          typeof response?.statusCode === "number" ? response.statusCode : 0;
        let body = "";
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          settle(unexpectedResponseError(statusCode, body));
          // Release the pending handshake after the promise is settled and the
          // listeners are detached: ws leaves the request open once a caller
          // handles `unexpected-response`, and an aborted request must not keep
          // the process alive after the failure is reported.
          request?.abort?.();
          closeRejectedSocket(socket);
        };

        response?.on("data", (chunk) => {
          if (finished || body.length >= MAX_UNEXPECTED_RESPONSE_BYTES) return;
          body += messageDataToString(chunk).slice(
            0,
            MAX_UNEXPECTED_RESPONSE_BYTES - body.length,
          );
          if (body.length >= MAX_UNEXPECTED_RESPONSE_BYTES) finish();
        });
        response?.on("end", finish);
        response?.on("close", finish);
        if (!response) {
          finish();
          return;
        }
        rejectionTimer = setTimeout(finish, UNEXPECTED_RESPONSE_TIMEOUT_MS);
      }),
    );
  });
}

function rawEventData(event: unknown): unknown {
  if (event && typeof event === "object" && "data" in event) {
    return (event as { data: unknown }).data;
  }
  return event;
}

export function messageDataToString(data: unknown): string {
  const raw = rawEventData(data);
  if (typeof raw === "string") return raw;
  if (raw instanceof ArrayBuffer) {
    return new TextDecoder().decode(raw);
  }
  if (raw instanceof Uint8Array) {
    return new TextDecoder().decode(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    return new TextDecoder().decode(
      new Uint8Array(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength),
    );
  }
  return String(raw);
}

export function parseProtocolMessage(event: unknown): WsProtocolMessage {
  return JSON.parse(messageDataToString(event)) as WsProtocolMessage;
}

export function appServerSocketOptions(
  authToken: string | undefined,
): AppServerSocketOptions | undefined {
  if (authToken === undefined) {
    return undefined;
  }
  const token = authToken.trim();
  if (!token) {
    throw new Error("app-server auth token must not be empty");
  }
  return { headers: { Authorization: `Bearer ${token}` } };
}
