import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type RequestOptions, request } from "node:http";
import {
  type SubagentProcessExit,
  spawnSubagentProcess,
} from "@/agent/subagents/subagent-process";

const DEFAULT_TIMEOUT_MS = 30_000;
const CAPTURE_LIMIT = 4096;
const LISTENING_PATTERN =
  /opencode server listening on (http:\/\/127\.0\.0\.1:(\d+))/;

export interface OpenCodeEvent {
  type: string;
  properties: {
    sessionID?: string;
    part?: {
      sessionID: string;
      type: string;
      callID?: string;
      tool?: string;
      state?: { status: string; input?: unknown };
    };
  };
}

/** The stdout/stderr surface this module needs from the spawned server. */
export interface OpenCodeServerStream {
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
}

/** Narrow child-process shape, so tests can inject a fake instead of opencode. */
export interface OpenCodeServerProcess {
  pid?: number;
  stdin: { end(): void };
  stdout: OpenCodeServerStream;
  stderr: OpenCodeServerStream;
  once(event: "error", listener: (error: Error) => void): unknown;
  kill?(signal?: NodeJS.Signals): boolean;
}

export interface OpenCodeManagedProcess {
  process: OpenCodeServerProcess;
  completion: Promise<SubagentProcessExit>;
  wasAborted(): boolean;
}

export type OpenCodeSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => OpenCodeManagedProcess;

export interface OpenCodeHttpResponse extends AsyncIterable<Buffer | string> {
  statusCode?: number;
  setEncoding(encoding: BufferEncoding): unknown;
}

export interface OpenCodeClientRequest {
  once(event: "error", listener: (error: Error) => void): unknown;
  end(body?: string): void;
}

export type OpenCodeHttpRequest = (
  url: URL,
  options: RequestOptions,
  onResponse: (response: OpenCodeHttpResponse) => void,
) => OpenCodeClientRequest;

export interface OpenCodeServerDependencies {
  spawn?: OpenCodeSpawn;
  httpRequest?: OpenCodeHttpRequest;
  timeoutMs?: number;
}

const children = new Set<OpenCodeServerProcess>();
let exitCleanupInstalled = false;

function trackProcess(child: OpenCodeServerProcess): void {
  children.add(child);
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  process.once("exit", () => {
    // Exit handlers cannot await the normal graceful process-group shutdown.
    for (const running of children) {
      if (!running.pid) continue;
      try {
        if (process.platform === "win32") {
          spawnSync("taskkill.exe", ["/pid", String(running.pid), "/t", "/f"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 3000,
          });
        } else {
          process.kill(-running.pid, "SIGKILL");
        }
      } catch {
        running.kill?.("SIGKILL");
      }
    }
  });
}

const defaultHttpRequest: OpenCodeHttpRequest = request;

/**
 * Private, authenticated loopback server; never attaches to a user's server.
 * The random password is passed only through the child env and request headers,
 * and is redacted from every error message this class builds.
 */
export class OpenCodeServer {
  private readonly lifetime = new AbortController();
  private readonly password = randomUUID();
  private readonly timeoutMs: number;
  private readonly httpRequest: OpenCodeHttpRequest;
  private readonly ready: Promise<void>;
  private readonly stopped: Promise<void>;
  private url = "";
  private directory: string;

  constructor(
    cwd: string,
    env: NodeJS.ProcessEnv,
    deps: OpenCodeServerDependencies = {},
  ) {
    this.directory = cwd;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.httpRequest = deps.httpRequest ?? defaultHttpRequest;
    const spawn = deps.spawn ?? spawnSubagentProcess;
    const running = spawn(
      "opencode",
      ["serve", "--hostname=127.0.0.1", "--port=0"],
      {
        cwd,
        env: {
          ...env,
          OPENCODE_SERVER_USERNAME: "opencode",
          OPENCODE_SERVER_PASSWORD: this.password,
        },
        signal: this.lifetime.signal,
      },
    );
    trackProcess(running.process);
    running.process.stdin.end();
    this.stopped = running.completion.then(() => {
      children.delete(running.process);
    });

    let stdout = "";
    let stderr = "";
    running.process.stdout.setEncoding("utf8");
    running.process.stderr.setEncoding("utf8");
    running.process.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-CAPTURE_LIMIT);
    });

    this.ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.close(new Error("OpenCode server startup timed out"));
      }, this.timeoutMs);
      const abort = () => {
        clearTimeout(timeout);
        reject(this.lifetime.signal.reason);
      };
      this.lifetime.signal.addEventListener("abort", abort, { once: true });
      running.process.stdout.on("data", (chunk: string) => {
        stdout = (stdout + chunk).slice(-CAPTURE_LIMIT);
        const listening = stdout.match(LISTENING_PATTERN);
        const listeningUrl = listening?.[1];
        const portText = listening?.[2];
        if (!listeningUrl || !portText) return;
        const port = Number(portText);
        if (!Number.isInteger(port) || port < 1 || port > 65_535) return;
        this.url = listeningUrl;
        clearTimeout(timeout);
        this.lifetime.signal.removeEventListener("abort", abort);
        resolve();
      });
      running.process.once("error", (error: Error) => {
        this.close(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? new Error("Required executable 'opencode' was not found on PATH")
            : error,
        );
      });
    });
    // A caller may never await `connect()`; an exited server must not surface
    // as an unhandled rejection.
    void this.ready.catch(() => undefined);
    void running.completion.then(({ exitCode }) => {
      this.close(
        new Error(
          this.redact(
            `OpenCode server exited (${exitCode ?? "unknown"}): ${stderr}`,
          ),
        ),
      );
    });
  }

  async connect(signal?: AbortSignal): Promise<void> {
    const abort = () => this.close(new Error("OpenCode startup cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      await this.ready;
      this.lifetime.signal.throwIfAborted();
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  setDirectory(directory: string): void {
    this.directory = directory;
  }

  close(reason = new Error("OpenCode server closed")): Promise<void> {
    this.lifetime.abort(reason);
    return this.stopped;
  }

  private redact(message: string): string {
    return message.split(this.password).join("[redacted]");
  }

  private async response(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<OpenCodeHttpResponse> {
    this.lifetime.signal.throwIfAborted();
    if (!this.url) throw new Error("OpenCode server is not connected");
    const url = new URL(path, this.url);
    url.searchParams.set("directory", this.directory);
    const response = await new Promise<OpenCodeHttpResponse>(
      (resolve, reject) => {
        const req = this.httpRequest(
          url,
          {
            method: body === undefined ? "GET" : "POST",
            // Each server owns its connections. A restarted OpenCode can reuse
            // its default port; global fetch pooling can reuse a stale stream.
            agent: false,
            signal: signal
              ? AbortSignal.any([this.lifetime.signal, signal])
              : this.lifetime.signal,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}`,
            },
          },
          resolve,
        );
        req.once("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      },
    );
    if (!response.statusCode || response.statusCode >= 400) {
      const detail = (await responseText(response)).slice(0, CAPTURE_LIMIT);
      throw new Error(
        this.redact(
          `OpenCode ${path} failed (${response.statusCode ?? "unknown"}): ${detail}`,
        ),
      );
    }
    return response;
  }

  async request<T>(
    path: string,
    body?: unknown,
    longRunning = false,
  ): Promise<T> {
    const response = await this.response(
      path,
      body,
      longRunning ? undefined : AbortSignal.timeout(this.timeoutMs),
    );
    return JSON.parse(await responseText(response)) as T;
  }

  /** Subscribe before submitting a prompt so even fast tool calls are visible. */
  async events(
    onEvent: (event: OpenCodeEvent) => void,
  ): Promise<{ completion: Promise<void> }> {
    const response = await this.response("/event");
    const completion = (async () => {
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const value of response) {
        buffer +=
          typeof value === "string"
            ? value
            : decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (data) onEvent(JSON.parse(data) as OpenCodeEvent);
          boundary = buffer.indexOf("\n\n");
        }
      }
      throw new Error("OpenCode event stream closed");
    })();
    // Do not await the stream here: only wait for subscription headers.
    void completion.catch(() => undefined);
    return { completion };
  }
}

async function responseText(response: OpenCodeHttpResponse): Promise<string> {
  response.setEncoding("utf8");
  let text = "";
  for await (const chunk of response) text += chunk;
  return text;
}
