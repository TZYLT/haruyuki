import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:http";
import { PassThrough } from "node:stream";
import {
  type OpenCodeEvent,
  type OpenCodeHttpRequest,
  type OpenCodeHttpResponse,
  OpenCodeServer,
  type OpenCodeServerProcess,
  type OpenCodeSpawn,
} from "./opencode-server";

class FakeChildProcess implements OpenCodeServerProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = {
    end: (): void => {
      this.stdinEnded = true;
    },
  };
  pid: number | undefined;
  stdinEnded = false;
  private readonly emitter = new EventEmitter();

  once(event: "error", listener: (error: Error) => void): this {
    this.emitter.once(event, listener);
    return this;
  }

  fail(error: Error): void {
    this.emitter.emit("error", error);
  }
}

interface FakeServerExit {
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
}

class FakeServer {
  readonly calls: Array<{
    command: string;
    args: string[];
    options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };
  }> = [];
  readonly child = new FakeChildProcess();
  aborted = false;
  private readonly finish: (exit: FakeServerExit) => void;
  readonly completion: Promise<FakeServerExit>;

  constructor() {
    let finish!: (exit: FakeServerExit) => void;
    this.completion = new Promise((resolve) => {
      finish = resolve;
    });
    this.finish = finish;
  }

  readonly spawn: OpenCodeSpawn = (command, args, options) => {
    this.calls.push({ command, args, options });
    options.signal?.addEventListener("abort", () => {
      this.aborted = true;
      // A real group kill resolves completion; mirror that so close() settles.
      this.finish({ exitCode: 0, exitSignal: null });
    });
    return {
      process: this.child,
      completion: this.completion,
      wasAborted: () => this.aborted,
    };
  };

  get env(): NodeJS.ProcessEnv {
    return this.calls[0]?.options.env ?? {};
  }

  listen(port = 4321): void {
    this.child.stdout.emit(
      "data",
      `opencode server listening on http://127.0.0.1:${port}\n`,
    );
  }

  exitWith(exitCode: number | null = 0): void {
    this.finish({ exitCode, exitSignal: null });
  }
}

interface RecordedCall {
  url: URL;
  options: RequestOptions;
  body?: string;
}

function jsonResponse(body: unknown, statusCode = 200): OpenCodeHttpResponse {
  const stream = new PassThrough() as PassThrough & {
    statusCode?: number;
  };
  stream.statusCode = statusCode;
  stream.end(JSON.stringify(body));
  return stream;
}

function httpFixture(respond: (record: RecordedCall) => OpenCodeHttpResponse): {
  httpRequest: OpenCodeHttpRequest;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const httpRequest: OpenCodeHttpRequest = (url, options, onResponse) => {
    const record: RecordedCall = { url, options };
    calls.push(record);
    return {
      once: () => undefined,
      end: (body?: string) => {
        record.body = body;
        onResponse(respond(record));
      },
    };
  };
  return { httpRequest, calls };
}

function header(options: RequestOptions, name: string): string {
  const headers = options.headers as Record<string, string> | undefined;
  return headers?.[name] ?? "";
}

describe("OpenCodeServer", () => {
  test("spawns a private loopback server and connects on the listening line", async () => {
    const fake = new FakeServer();
    const server = new OpenCodeServer(
      "C:/repo",
      { PATH: "/bin" },
      { spawn: fake.spawn },
    );
    fake.listen(4321);
    await server.connect();

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.command).toBe("opencode");
    expect(fake.calls[0]?.args).toEqual([
      "serve",
      "--hostname=127.0.0.1",
      "--port=0",
    ]);
    expect(fake.calls[0]?.options.cwd).toBe("C:/repo");
    expect(fake.env.OPENCODE_SERVER_USERNAME).toBe("opencode");
    expect(fake.env.OPENCODE_SERVER_PASSWORD).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.child.stdinEnded).toBe(true);
    await server.close();
  });

  test("sends JSON requests with directory query and Basic auth", async () => {
    const fake = new FakeServer();
    const http = httpFixture(() => jsonResponse({ id: "ses_1" }));
    const server = new OpenCodeServer(
      "C:/repo",
      {},
      { spawn: fake.spawn, httpRequest: http.httpRequest },
    );
    fake.listen(4321);
    await server.connect();
    server.setDirectory("C:/repo/sub");

    const info = await server.request<{ id: string }>("/session/ses_1");
    expect(info).toEqual({ id: "ses_1" });

    const call = http.calls[0];
    expect(call?.url.origin).toBe("http://127.0.0.1:4321");
    expect(call?.url.pathname).toBe("/session/ses_1");
    expect(call?.url.searchParams.get("directory")).toBe("C:/repo/sub");
    expect(call?.options.method).toBe("GET");
    expect(call?.options.agent).toBe(false);
    if (!call) throw new Error("expected a request");
    const password = String(fake.env.OPENCODE_SERVER_PASSWORD);
    const expected = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    expect(header(call.options, "Authorization")).toBe(expected);
    await server.close();
  });

  test("posts a body only when one is supplied", async () => {
    const fake = new FakeServer();
    const http = httpFixture(() => jsonResponse({ id: "ses_2" }));
    const server = new OpenCodeServer(
      "C:/repo",
      {},
      { spawn: fake.spawn, httpRequest: http.httpRequest },
    );
    fake.listen();
    await server.connect();

    await server.request("/session", { title: "work" });
    expect(http.calls[0]?.options.method).toBe("POST");
    expect(http.calls[0]?.body).toBe(JSON.stringify({ title: "work" }));
    await server.close();
  });

  test("surfaces a readable error when the executable is missing", async () => {
    const fake = new FakeServer();
    const server = new OpenCodeServer(
      "C:/repo",
      {},
      { spawn: fake.spawn, timeoutMs: 50 },
    );
    const pending = server.connect();
    fake.child.fail(
      Object.assign(new Error("spawn opencode ENOENT"), { code: "ENOENT" }),
    );

    await expect(pending).rejects.toThrow(
      "Required executable 'opencode' was not found on PATH",
    );
    expect(fake.aborted).toBe(true);
  });

  test("rejects startup after the injected timeout and stops the process", async () => {
    const fake = new FakeServer();
    const server = new OpenCodeServer(
      "C:/repo",
      {},
      { spawn: fake.spawn, timeoutMs: 10 },
    );
    await expect(server.connect()).rejects.toThrow(
      "OpenCode server startup timed out",
    );
    expect(fake.aborted).toBe(true);
    await server.close();
  });

  test("ignores a listening line that is not private loopback", async () => {
    const fake = new FakeServer();
    const server = new OpenCodeServer(
      "C:/repo",
      {},
      { spawn: fake.spawn, timeoutMs: 10 },
    );
    const pending = server.connect();
    fake.child.stdout.emit(
      "data",
      "opencode server listening on http://192.168.1.5:4321\n",
    );
    await expect(pending).rejects.toThrow("OpenCode server startup timed out");
    await server.close();
  });

  test("keeps only the last stderr bytes and redacts the password", async () => {
    const fake = new FakeServer();
    const server = new OpenCodeServer(
      "C:/repo",
      {},
      { spawn: fake.spawn, timeoutMs: 50 },
    );
    const pending = server.connect();
    const password = String(fake.env.OPENCODE_SERVER_PASSWORD);
    fake.child.stderr.emit("data", `HEAD${"x".repeat(5000)}`);
    fake.child.stderr.emit("data", `TAIL auth=${password}`);
    fake.exitWith(7);

    const error = await pending.then(
      () => new Error("expected startup to fail"),
      (reason: Error) => reason,
    );
    expect(error.message).toContain("OpenCode server exited (7)");
    expect(error.message).toContain("TAIL");
    expect(error.message).not.toContain("HEAD");
    expect(error.message).not.toContain(password);
    expect(error.message).toContain("[redacted]");
    expect(error.message.length).toBeLessThan(4200);
  });

  test("streams SSE frames across chunk boundaries", async () => {
    const fake = new FakeServer();
    const stream = new PassThrough() as PassThrough & {
      statusCode?: number;
    };
    stream.statusCode = 200;
    const http: OpenCodeHttpRequest = (_url, _options, onResponse) => {
      onResponse(stream);
      return { once: () => undefined, end: () => undefined };
    };
    const server = new OpenCodeServer(
      "C:/repo",
      {},
      { spawn: fake.spawn, httpRequest: http },
    );
    fake.listen();
    await server.connect();

    const events: OpenCodeEvent[] = [];
    const { completion } = await server.events((event) => events.push(event));

    stream.write('data: {"type":"first",');
    stream.write('"properties":{}}\n\n');
    stream.write('data: {"type":"second","properties":{"sessionID":"ses_1"}}');
    stream.write("\r\n\r\n");
    stream.end();

    await expect(completion).rejects.toThrow("event stream closed");
    expect(events.map((event) => event.type)).toEqual(["first", "second"]);
    expect(events[1]?.properties.sessionID).toBe("ses_1");
    await server.close();
  });

  test("rejects requests once the server is closed", async () => {
    const fake = new FakeServer();
    const http = httpFixture(() => jsonResponse({ ok: true }));
    const server = new OpenCodeServer(
      "C:/repo",
      {},
      { spawn: fake.spawn, httpRequest: http.httpRequest },
    );
    fake.listen();
    await server.connect();
    await server.close();

    expect(fake.aborted).toBe(true);
    await expect(server.request("/session")).rejects.toThrow(
      "OpenCode server closed",
    );
  });
});
