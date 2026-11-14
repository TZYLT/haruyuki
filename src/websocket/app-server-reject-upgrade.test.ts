import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { rejectUpgrade } from "@/websocket/app-server";

describe("app-server upgrade rejection", () => {
  test("rejects upgrades with a JSON body and a matching content-length", async () => {
    const socket = new PassThrough();
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));

    rejectUpgrade(socket, 403, "Forbidden");
    await new Promise((resolve) => socket.once("end", resolve));

    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
    const head = raw.slice(0, raw.indexOf("\r\n\r\n"));
    expect(head).toContain("HTTP/1.1 403 Forbidden");
    expect(head).toContain("Content-Type: application/json");
    expect(Number(/Content-Length: (\d+)/.exec(head)?.[1])).toBe(
      Buffer.byteLength(body),
    );
    expect(JSON.parse(body)).toEqual({ error: "Forbidden" });
  });
});
