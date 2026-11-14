import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  removeListeningFile,
  resolveWsUrlFilePath,
  writeListeningFile as writeFile,
  writeListeningFile,
} from "@/cli/helpers/ws-url-file";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "ws-url-file-"));
}

describe("resolveWsUrlFilePath", () => {
  test("accepts a posix absolute path and returns it", () => {
    expect(resolveWsUrlFilePath("/tmp/haruyuki/listening.json", "linux")).toBe(
      "/tmp/haruyuki/listening.json",
    );
  });

  test("accepts a Windows absolute path and resolves it with win32 rules", () => {
    expect(
      resolveWsUrlFilePath("C:/Users/me/AppData/Local/Temp/s.json", "win32"),
    ).toBe("C:\\Users\\me\\AppData\\Local\\Temp\\s.json");
  });

  test("rejects a relative path instead of resolving it against the cwd", () => {
    expect(() => resolveWsUrlFilePath("listening.json", "linux")).toThrow(
      "requires an absolute path",
    );
    expect(() => resolveWsUrlFilePath("./tmp/s.json", "win32")).toThrow(
      "requires an absolute path",
    );
  });

  test("rejects an MSYS-style path on win32 with a Windows rewrite", () => {
    expect(() => resolveWsUrlFilePath("/c/Users/me/s.json", "win32")).toThrow(
      'MSYS path "/c/Users/me/s.json"',
    );
    expect(() => resolveWsUrlFilePath("/c/Users/me/s.json", "win32")).toThrow(
      'e.g. "C:\\Users\\me\\s.json"',
    );
    expect(() =>
      resolveWsUrlFilePath("/cygdrive/d/tmp/s.json", "win32"),
    ).toThrow('e.g. "D:\\tmp\\s.json"');
  });

  test("a rooted path stays legal off Windows (MSYS check is win32-only)", () => {
    expect(resolveWsUrlFilePath("/c/tmp/s.json", "linux")).toBe(
      "/c/tmp/s.json",
    );
  });

  test("rejects an empty path", () => {
    expect(() => resolveWsUrlFilePath("   ", "linux")).toThrow(
      "requires a non-empty path",
    );
  });
});

describe("writeListeningFile", () => {
  test("creates missing parent directories and writes the payload", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "nested", "deeper", "listening.json");
      writeListeningFile(target, {
        url: "ws://127.0.0.1:4500",
        controlUrl: "ws://127.0.0.1:4500/control",
        pid: 4242,
        started: "2026-11-13T00:00:00.000Z",
      });

      const parsed = JSON.parse(readFileSync(target, "utf8")) as Record<
        string,
        unknown
      >;
      expect(parsed).toEqual({
        url: "ws://127.0.0.1:4500",
        controlUrl: "ws://127.0.0.1:4500/control",
        pid: 4242,
        started: "2026-11-13T00:00:00.000Z",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("never publishes a credential field", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      writeListeningFile(target, {
        url: "ws://127.0.0.1:4500",
        controlUrl: "ws://127.0.0.1:4500/control",
        pid: 1,
        started: "2026-11-13T00:00:00.000Z",
      });
      const body = readFileSync(target, "utf8");
      expect(body).not.toMatch(/token|secret|authorization/i);
      expect(Object.keys(JSON.parse(body) as object).sort()).toEqual([
        "controlUrl",
        "pid",
        "started",
        "url",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("replaces an existing file and leaves no temp file behind", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      writeFileSync(target, '{"stale":true}', "utf8");
      writeListeningFile(target, {
        url: "ws://127.0.0.1:4501",
        controlUrl: "ws://127.0.0.1:4501/control",
        pid: 7,
        started: "2026-11-13T00:00:01.000Z",
      });

      expect(
        (JSON.parse(readFileSync(target, "utf8")) as { pid: number }).pid,
      ).toBe(7);
      expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual(
        [],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reads the target through a rename, so a reader never sees a partial file", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      const seen: string[] = [];
      writeListeningFile(
        target,
        {
          url: "ws://127.0.0.1:4502",
          controlUrl: "ws://127.0.0.1:4502/control",
          pid: 8,
          started: "2026-11-13T00:00:02.000Z",
        },
        {
          rename: (from, to) => {
            // At rename time the temp file is already complete JSON.
            seen.push(readFileSync(from, "utf8"));
            expect(from).not.toBe(to);
            expect(dirname(from)).toBe(dirname(to));
            writeFileSync(to, readFileSync(from));
          },
        },
      );
      expect(JSON.parse(seen[0] ?? "null")).toMatchObject({ pid: 8 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("retries a transient EBUSY and then succeeds", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      let attempts = 0;
      const delays: number[] = [];
      writeListeningFile(
        target,
        {
          url: "ws://127.0.0.1:4503",
          controlUrl: "ws://127.0.0.1:4503/control",
          pid: 9,
          started: "2026-11-13T00:00:03.000Z",
        },
        {
          sleep: (ms) => delays.push(ms),
          rename: (from, to) => {
            attempts += 1;
            if (attempts < 3) {
              throw Object.assign(new Error("EBUSY: resource busy"), {
                code: "EBUSY",
              });
            }
            writeFileSync(to, readFileSync(from));
          },
        },
      );
      expect(attempts).toBe(3);
      expect(delays).toEqual([50, 50]);
      expect(existsSync(target)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("gives up after 3 retries (4 attempts) and cleans the temp file up", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      let attempts = 0;
      expect(() =>
        writeFile(
          target,
          {
            url: "ws://127.0.0.1:4504",
            controlUrl: "ws://127.0.0.1:4504/control",
            pid: 10,
            started: "2026-11-13T00:00:04.000Z",
          },
          {
            sleep: () => {},
            rename: () => {
              attempts += 1;
              throw Object.assign(new Error("EPERM: operation not permitted"), {
                code: "EPERM",
              });
            },
          },
        ),
      ).toThrow("EPERM");
      expect(attempts).toBe(4);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not retry an error that is not EBUSY/EPERM", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      let attempts = 0;
      expect(() =>
        writeListeningFile(
          target,
          {
            url: "ws://127.0.0.1:4505",
            controlUrl: "ws://127.0.0.1:4505/control",
            pid: 11,
            started: "2026-11-13T00:00:05.000Z",
          },
          {
            sleep: () => {
              throw new Error("must not sleep");
            },
            rename: () => {
              attempts += 1;
              throw Object.assign(new Error("EACCES"), { code: "EACCES" });
            },
          },
        ),
      ).toThrow("EACCES");
      expect(attempts).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed rename leaves the previously published file intact", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      writeFileSync(target, '{"previous":true}', "utf8");

      expect(() =>
        writeListeningFile(
          target,
          {
            url: "ws://127.0.0.1:4508",
            controlUrl: "ws://127.0.0.1:4508/control",
            pid: 14,
            started: "2026-11-13T00:00:08.000Z",
          },
          {
            sleep: () => {},
            rename: () => {
              throw Object.assign(new Error("EPERM: operation not permitted"), {
                code: "EPERM",
              });
            },
          },
        ),
      ).toThrow("EPERM");

      // A reader keeps the last complete file rather than a partial or a gap.
      expect(readFileSync(target, "utf8")).toBe('{"previous":true}');
      expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual(
        [],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("removeListeningFile", () => {
  test("removes a published file", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      writeListeningFile(target, {
        url: "ws://127.0.0.1:4506",
        controlUrl: "ws://127.0.0.1:4506/control",
        pid: 12,
        started: "2026-11-13T00:00:06.000Z",
      });
      removeListeningFile(target);
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("is idempotent: the exit hook may run after a shutdown path already did", () => {
    const root = makeTempDir();
    try {
      const target = join(root, "listening.json");
      writeListeningFile(target, {
        url: "ws://127.0.0.1:4507",
        controlUrl: "ws://127.0.0.1:4507/control",
        pid: 13,
        started: "2026-11-13T00:00:07.000Z",
      });
      removeListeningFile(target);
      expect(() => removeListeningFile(target)).not.toThrow();
      expect(() =>
        removeListeningFile(join(root, "never-existed")),
      ).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not delete a file this process never published", () => {
    const root = makeTempDir();
    try {
      // The shutdown and startup-failure paths call the remover whenever the
      // flag was given, even if no write ever happened. The flag names a path
      // the user chose, so removing an unpublished file would delete one this
      // process never created.
      const target = join(root, "user-owned.json");
      writeFileSync(target, '{"keep":true}', "utf8");

      removeListeningFile(target);

      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe('{"keep":true}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
