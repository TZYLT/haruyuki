import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { createFileCommandSession } from "./file-commands";
import {
  handleWriteFileCommand,
  resolveBinaryWritePath,
  writeBase64File,
  writeUtf8FileViaTools,
} from "./write-file-command";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff,
]);

describe("listener base64 write_file", () => {
  const tempDirs: string[] = [];
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;

  afterEach(async () => {
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function tempRoot(prefix = "letta-write-file-"): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(root);
    return root;
  }

  function createHarness() {
    const sent: unknown[] = [];
    const tasks: Promise<void>[] = [];
    const session = createFileCommandSession({
      socket: {} as WebSocket,
      safeSocketSend: (_socket, payload) => {
        sent.push(payload);
        return true;
      },
      runDetachedListenerTask: (_commandName, task) => {
        tasks.push(task());
      },
    });
    return {
      sent,
      async send(command: Record<string, unknown>) {
        const handled = session.handle({ type: "write_file", ...command });
        await Promise.all(tasks.splice(0));
        return handled;
      },
    };
  }

  describe("resolveBinaryWritePath", () => {
    test("expands a leading ~ and ~/ against the listener home", async () => {
      const home = await tempRoot("letta-write-file-home-");
      process.env.HOME = home;

      expect(resolveBinaryWritePath("~")).toBe(home);
      expect(resolveBinaryWritePath("~/downloads/x.bin")).toBe(
        join(home, "downloads", "x.bin"),
      );
    });

    test("resolves absolute paths and rejects relative ones", async () => {
      const root = await tempRoot();
      expect(resolveBinaryWritePath(join(root, "a", "b.bin"))).toBe(
        join(root, "a", "b.bin"),
      );
      expect(() => resolveBinaryWritePath("relative.bin")).toThrow(
        "write_file requires an absolute path or a ~/ path",
      );
      expect(() => resolveBinaryWritePath("")).toThrow(
        "write_file requires an absolute path or a ~/ path",
      );
    });

    test("rejects ~/ paths that climb out of the home directory", async () => {
      const home = await tempRoot("letta-write-file-home-");
      process.env.HOME = home;

      // `path.join` collapses `..` silently, so `~/../x` used to land beside
      // the home directory instead of inside it.
      expect(() => resolveBinaryWritePath("~/../x.bin")).toThrow(
        'write_file path "~/../x.bin" escapes the home directory',
      );
      expect(() => resolveBinaryWritePath("~/../../etc/x")).toThrow(
        "escapes the home directory",
      );
      // A `..` that stays inside the home directory is still a valid target.
      expect(resolveBinaryWritePath("~/a/../b.bin")).toBe(join(home, "b.bin"));
      // A filename that merely starts with two dots is not a traversal.
      expect(resolveBinaryWritePath("~/..notes")).toBe(join(home, "..notes"));
    });

    test("does not confuse a sibling directory with a home prefix", async () => {
      const parent = await tempRoot("letta-write-file-home-");
      const home = join(parent, "home");
      const sibling = join(parent, "home-evil");
      process.env.HOME = home;

      // A `startsWith(home)` prefix check would wrongly accept `home-evil`.
      expect(() => resolveBinaryWritePath("~/../home-evil/x.bin")).toThrow(
        "escapes the home directory",
      );
      expect(sibling.startsWith(home)).toBe(true);
    });
  });

  describe("writeBase64File", () => {
    test("writes the decoded bytes, creates parent dirs, and reports size", async () => {
      const root = await tempRoot();
      const target = join(root, "a", "b", "image.png");

      const written = await writeBase64File({
        path: target,
        content: PNG_BYTES.toString("base64"),
      });

      expect(written).toEqual({ path: target, bytesWritten: PNG_BYTES.length });
      expect(await readFile(target)).toEqual(PNG_BYTES);
    });

    test("rejects invalid base64 length and characters before writing", async () => {
      const root = await tempRoot();
      const target = join(root, "bad.bin");

      await expect(
        writeBase64File({ path: target, content: "abc" }),
      ).rejects.toThrow("write_file content is not valid base64");
      await expect(
        writeBase64File({ path: target, content: "not base64!" }),
      ).rejects.toThrow("write_file content is not valid base64");
      await expect(stat(target)).rejects.toThrow();
    });

    test("appends chunks when append is set", async () => {
      const root = await tempRoot();
      const target = join(root, "file.bin");
      await writeFile(target, "stale contents");

      await writeBase64File({
        path: target,
        content: Buffer.from([1, 2, 3]).toString("base64"),
      });
      const appended = await writeBase64File({
        path: target,
        content: Buffer.from([4, 5]).toString("base64"),
        append: true,
      });

      expect(appended.bytesWritten).toBe(2);
      expect(await readFile(target)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
    });

    test("move_to publishes the temporary file and removes the source path", async () => {
      const root = await tempRoot();
      const partial = join(root, "x.bin.partial-1");
      const target = join(root, "final", "x.bin");

      await writeBase64File({
        path: partial,
        content: Buffer.from([1, 2]).toString("base64"),
      });
      const published = await writeBase64File({
        path: partial,
        content: Buffer.from([3]).toString("base64"),
        append: true,
        move_to: target,
      });

      expect(published).toEqual({ path: target, bytesWritten: 1 });
      expect(await readFile(target)).toEqual(Buffer.from([1, 2, 3]));
      await expect(stat(partial)).rejects.toThrow();
    });

    test("move_to replaces an existing destination", async () => {
      const root = await tempRoot();
      const partial = join(root, "out.bin.partial");
      const target = join(root, "out.bin");
      await writeFile(target, "old");

      const published = await writeBase64File({
        path: partial,
        content: Buffer.from("new").toString("base64"),
        move_to: target,
      });

      expect(published.path).toBe(target);
      expect(await readFile(target, "utf8")).toBe("new");
    });

    test("retries a Windows sharing violation when publishing move_to", async () => {
      const root = await tempRoot();
      const partial = join(root, "retry.bin.partial");
      const target = join(root, "retry.bin");

      let attempts = 0;
      const flaky = async (source: string, destination: string) => {
        attempts += 1;
        // Antivirus/indexer hold on the fresh temp file, twice, then release.
        if (attempts <= 2) {
          throw Object.assign(new Error("EPERM: operation not permitted"), {
            code: "EPERM",
          });
        }
        await rename(source, destination);
      };

      const published = await writeBase64File({
        path: partial,
        content: Buffer.from([7]).toString("base64"),
        move_to: target,
        platform: "win32",
        rename: flaky,
      });

      expect(attempts).toBe(3);
      expect(published).toEqual({ path: target, bytesWritten: 1 });
      expect(await readFile(target)).toEqual(Buffer.from([7]));
    });

    test("does not retry the same violation on a non-Windows platform", async () => {
      const root = await tempRoot();
      const partial = join(root, "no-retry.bin.partial");
      const target = join(root, "no-retry.bin");

      const alwaysBusy = async () => {
        throw Object.assign(new Error("EBUSY: resource busy"), {
          code: "EBUSY",
        });
      };

      await expect(
        writeBase64File({
          path: partial,
          content: Buffer.from([1]).toString("base64"),
          move_to: target,
          platform: "linux",
          rename: alwaysBusy,
        }),
      ).rejects.toThrow("EBUSY");
    });

    test("writes ~/ paths under the home directory", async () => {
      const home = await tempRoot("letta-write-file-home-");
      process.env.HOME = home;

      const written = await writeBase64File({
        path: "~/downloads/x.bin",
        content: Buffer.from("ok").toString("base64"),
      });

      expect(written.path).toBe(join(home, "downloads", "x.bin"));
      expect(await readFile(written.path, "utf8")).toBe("ok");
    });

    test("writes text payloads as raw bytes without newline normalisation", async () => {
      const root = await tempRoot();
      const target = join(root, "text.bin");
      const raw = "line1\r\nline2";
      await writeFile(target, "line1\nline2");

      await writeBase64File({
        path: target,
        content: Buffer.from(raw, "utf8").toString("base64"),
      });

      expect(await readFile(target, "utf8")).toBe(raw);
    });
  });

  describe("writeUtf8FileViaTools", () => {
    test("creates a new file through the Write tool", async () => {
      const root = await tempRoot();
      const target = join(root, "nested", "notes.txt");

      await writeUtf8FileViaTools(target, "hi\n");

      expect(await readFile(target, "utf8")).toBe("hi\n");
    });

    test("replaces the content of an existing file", async () => {
      const root = await tempRoot();
      const target = join(root, "notes.txt");
      await writeFile(target, "before\n");

      await writeUtf8FileViaTools(target, "after\n");

      expect(await readFile(target, "utf8")).toBe("after\n");
    });

    test("treats a CRLF-only difference as a no-op", async () => {
      const root = await tempRoot();
      const target = join(root, "notes.txt");
      await writeFile(target, "a\r\nb\r\n");

      await writeUtf8FileViaTools(target, "a\nb\n");

      // The Edit path would have normalised the file; a no-op leaves the
      // original CRLF bytes untouched.
      expect(await readFile(target, "utf8")).toBe("a\r\nb\r\n");
    });
  });

  describe("handleWriteFileCommand", () => {
    test("returns the legacy response shape for utf8 writes", async () => {
      const root = await tempRoot();
      const target = join(root, "notes.txt");

      const response = await handleWriteFileCommand({
        type: "write_file",
        path: target,
        content: "hello\n",
        request_id: "r-utf8",
      });

      expect(response).toEqual({
        type: "write_file_response",
        request_id: "r-utf8",
        path: target,
        success: true,
      });
      expect(await readFile(target, "utf8")).toBe("hello\n");
    });

    test("returns bytes_written and the resolved path for base64 writes", async () => {
      const root = await tempRoot();
      const target = join(root, "image.png");

      const response = await handleWriteFileCommand({
        type: "write_file",
        path: target,
        content: PNG_BYTES.toString("base64"),
        encoding: "base64",
        request_id: "r-b64",
      });

      expect(response).toEqual({
        type: "write_file_response",
        request_id: "r-b64",
        path: target,
        bytes_written: PNG_BYTES.length,
        success: true,
      });
    });

    test("rejects append/move_to without the base64 encoding", async () => {
      const root = await tempRoot();

      await expect(
        handleWriteFileCommand({
          type: "write_file",
          path: join(root, "notes.txt"),
          content: "x",
          append: true,
          request_id: "r-bad-append",
        }),
      ).rejects.toThrow("write_file append/move_to require base64");
      await expect(
        handleWriteFileCommand({
          type: "write_file",
          path: join(root, "notes.txt"),
          content: "x",
          move_to: join(root, "moved.txt"),
          request_id: "r-bad-move",
        }),
      ).rejects.toThrow("write_file append/move_to require base64");
    });
  });

  describe("file-commands wiring", () => {
    test("sends a base64 success response with bytes_written", async () => {
      const root = await tempRoot();
      const target = join(root, "a", "image.png");
      const harness = createHarness();

      expect(
        await harness.send({
          path: target,
          content: PNG_BYTES.toString("base64"),
          encoding: "base64",
          request_id: "w1",
        }),
      ).toBe(true);
      expect(harness.sent).toEqual([
        {
          type: "write_file_response",
          request_id: "w1",
          path: target,
          bytes_written: PNG_BYTES.length,
          success: true,
        },
      ]);
      expect(await readFile(target)).toEqual(PNG_BYTES);
    });

    test("maps write failures onto success:false", async () => {
      const root = await tempRoot();
      const harness = createHarness();

      await harness.send({
        path: join(root, "bad.bin"),
        content: "not base64!",
        encoding: "base64",
        request_id: "w2",
      });
      await harness.send({
        path: "relative.bin",
        content: "",
        encoding: "base64",
        request_id: "w3",
      });

      expect(harness.sent).toEqual([
        expect.objectContaining({
          request_id: "w2",
          success: false,
          error: "write_file content is not valid base64",
        }),
        expect.objectContaining({
          request_id: "w3",
          success: false,
          error: "write_file requires an absolute path or a ~/ path",
        }),
      ]);
    });

    test("keeps the utf8 response shape through the session", async () => {
      const root = await tempRoot();
      const target = join(root, "notes.txt");
      const harness = createHarness();

      await harness.send({
        path: target,
        content: "hi\n",
        request_id: "w4",
      });

      expect(harness.sent).toEqual([
        {
          type: "write_file_response",
          request_id: "w4",
          path: target,
          success: true,
        },
      ]);
      expect(await readFile(target, "utf8")).toBe("hi\n");
    });
  });
});
