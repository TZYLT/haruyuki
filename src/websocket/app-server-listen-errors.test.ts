import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { startAppServer } from "@/websocket/app-server";

const ORIGINAL_DISABLE_MODS = process.env.HARUYUKI_DISABLE_MODS;
const ORIGINAL_DISABLE_CRON = process.env.HARUYUKI_DISABLE_CRON_SCHEDULER;

beforeEach(() => {
  process.env.HARUYUKI_DISABLE_MODS = "1";
  process.env.HARUYUKI_DISABLE_CRON_SCHEDULER = "1";
});

afterEach(() => {
  if (ORIGINAL_DISABLE_MODS === undefined) {
    delete process.env.HARUYUKI_DISABLE_MODS;
  } else {
    process.env.HARUYUKI_DISABLE_MODS = ORIGINAL_DISABLE_MODS;
  }
  if (ORIGINAL_DISABLE_CRON === undefined) {
    delete process.env.HARUYUKI_DISABLE_CRON_SCHEDULER;
  } else {
    process.env.HARUYUKI_DISABLE_CRON_SCHEDULER = ORIGINAL_DISABLE_CRON;
  }
});

/**
 * A stand-in for the `node:http` server whose `listen` fails the way the OS
 * would. A fake keeps the test independent of port availability (and of this
 * machine's privileged-port rules); only the error event and the promise wiring
 * are under test.
 */
function failingListenServer(error: NodeJS.ErrnoException): Server {
  const server = new EventEmitter() as unknown as Server;
  server.listen = (() => {
    queueMicrotask(() => {
      server.emit("error", error);
    });
    return server;
  }) as unknown as Server["listen"];
  return server;
}

/** Run `startAppServer` against a fake server and return what it threw. */
async function catchListenFailure(
  listenError: NodeJS.ErrnoException,
  listen: string,
): Promise<unknown> {
  const server = failingListenServer(listenError);
  try {
    await startAppServer({ listen, createHttpServer: () => server });
  } catch (error) {
    return error;
  }
  throw new Error("expected startAppServer to reject");
}

function errnoError(message: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe("app-server listen failures", () => {
  test("EADDRINUSE names the port, the host, the --listen escape hatch, and keeps the code", async () => {
    const original = errnoError(
      "listen EADDRINUSE: address already in use 127.0.0.1:46015",
      "EADDRINUSE",
    );

    const caught = await catchListenFailure(original, "ws://127.0.0.1:46015");

    expect(caught).toBeInstanceOf(Error);
    const error = caught as NodeJS.ErrnoException;
    expect(error.message).toBe(
      "Port 46015 on 127.0.0.1 is already in use. Stop the other process or pass --listen 127.0.0.1:46015.",
    );
    expect(error.code).toBe("EADDRINUSE");
    // The original errno object stays reachable instead of being discarded.
    expect(error.cause).toBe(original);
  });

  test("EACCES reports a permission failure and keeps the code", async () => {
    // A loopback host, so the non-loopback auth guard does not reject first.
    // Port 1023, not 80: 80 is the `ws:` default port, so `URL` drops it and
    // the listener would read as the ephemeral port 0.
    const original = errnoError(
      "listen EACCES: permission denied 127.0.0.1:1023",
      "EACCES",
    );

    const caught = await catchListenFailure(original, "ws://127.0.0.1:1023");

    expect(caught).toBeInstanceOf(Error);
    const error = caught as NodeJS.ErrnoException;
    expect(error.message).toBe(
      "Cannot bind 127.0.0.1:1023: permission denied.",
    );
    expect(error.code).toBe("EACCES");
    expect(error.cause).toBe(original);
  });

  test("a port-0 listen failure never invents a port number", async () => {
    const original = errnoError("listen EADDRINUSE", "EADDRINUSE");

    const caught = await catchListenFailure(original, "ws://127.0.0.1:0");

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      "Port <port> on 127.0.0.1 is already in use. Stop the other process or pass --listen 127.0.0.1:<port>.",
    );
  });

  test("an unrecognised listen error is rethrown unchanged", async () => {
    const original = new Error("listen EMFILE: too many open files");

    const caught = await catchListenFailure(original, "ws://127.0.0.1:46016");

    // Identity preserved: no wrapper, no rewritten message.
    expect(caught).toBe(original);
  });
});
