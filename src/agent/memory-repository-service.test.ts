import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getMemoryRemoteStatus,
  normalizeMemoryRemoteUrl,
  pushMemoryRemote,
  redactMemoryRemoteUrl,
  setMemoryRemote,
  unsetMemoryRemote,
} from "@/agent/memory-repository-service";
import { getLocalBackendMemoryFilesystemRoot } from "@/backend/local/paths";

/**
 * The local git remote service behind `/memory remote` and the
 * `memory_remote_*` wires.
 *
 * The repository fixture is a plain git repository created without the
 * engine's hooks (the service only writes git config and reads the log, so no
 * commit has to execute anything). The push itself is injected: this suite
 * must never reach a real remote.
 */

const AGENT = "agent-memory-remote";
const previousEnv = {
  home: process.env.HOME,
  haruyukiHome: process.env.HARUYUKI_HOME,
  localBackendDir: process.env.LETTA_LOCAL_BACKEND_DIR,
  localBackendEnabled: process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL,
};
let testHome: string;
let storageDir: string;

function memoryDir(): string {
  return getLocalBackendMemoryFilesystemRoot(AGENT, storageDir);
}

function createMemoryRepo(): void {
  const dir = memoryDir();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], {
    cwd: dir,
    windowsHide: true,
    stdio: "ignore",
  });
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "hryk-memory-remote-home-"));
  storageDir = mkdtempSync(join(tmpdir(), "hryk-memory-remote-store-"));
  process.env.HOME = testHome;
  process.env.HARUYUKI_HOME = testHome;
  process.env.LETTA_LOCAL_BACKEND_DIR = storageDir;
  process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL = "1";
});

afterEach(() => {
  if (previousEnv.home === undefined) delete process.env.HOME;
  else process.env.HOME = previousEnv.home;
  if (previousEnv.haruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousEnv.haruyukiHome;
  if (previousEnv.localBackendDir === undefined)
    delete process.env.LETTA_LOCAL_BACKEND_DIR;
  else process.env.LETTA_LOCAL_BACKEND_DIR = previousEnv.localBackendDir;
  if (previousEnv.localBackendEnabled === undefined)
    delete process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL;
  else
    process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL =
      previousEnv.localBackendEnabled;
  rmSync(testHome, { recursive: true, force: true });
  rmSync(storageDir, { recursive: true, force: true });
});

describe("redactMemoryRemoteUrl", () => {
  test("masks credentials in HTTPS URLs", () => {
    expect(redactMemoryRemoteUrl("https://user:token@host/path")).toBe(
      "https://user:***@host/path",
    );
  });

  test("leaves HTTPS URLs without passwords unchanged", () => {
    expect(redactMemoryRemoteUrl("https://user@host/path")).toBe(
      "https://user@host/path",
    );
  });

  test("leaves SSH URLs unchanged", () => {
    expect(redactMemoryRemoteUrl("git@github.com:owner/repo.git")).toBe(
      "git@github.com:owner/repo.git",
    );
  });

  test("leaves empty strings unchanged", () => {
    expect(redactMemoryRemoteUrl("")).toBe("");
  });

  test("redacts auth material git may echo in its output", () => {
    const output = [
      "fatal: unable to access https://user:secret@host/repo.git",
      "http.extraHeader=Authorization: Basic dXNlcjp0b2tlbg==",
      "token sk-let-abcdef123",
    ].join("\n");
    const redacted = redactMemoryRemoteUrl(output);
    expect(redacted).toContain("https://user:***@host/repo.git");
    expect(redacted).not.toContain("secret");
    expect(redacted).not.toContain("dXNlcjp0b2tlbg==");
    expect(redacted).not.toContain("sk-let-abcdef123");
  });
});

describe("normalizeMemoryRemoteUrl", () => {
  test("trims surrounding space and trailing slashes", () => {
    expect(normalizeMemoryRemoteUrl("  https://host/repo.git///  ")).toBe(
      "https://host/repo.git",
    );
  });

  test("an all-whitespace value normalizes to empty", () => {
    expect(normalizeMemoryRemoteUrl("   ")).toBe("");
  });
});

describe("the configured remote", () => {
  test("set stores the URL and reports a redacted copy", async () => {
    createMemoryRepo();
    const result = await setMemoryRemote(
      AGENT,
      "https://user:secret@host/memory.git",
    );
    expect(result.url).toBe("https://user:***@host/memory.git");
    expect(result.initialPush).toBeNull();

    const status = await getMemoryRemoteStatus(AGENT);
    expect(status.configured).toBe(true);
    expect(status.url).toBe("https://user:***@host/memory.git");
    expect(status.repoPresent).toBe(true);
  });

  test("unset removes the URL and reports what it was", async () => {
    createMemoryRepo();
    await setMemoryRemote(AGENT, "https://host/memory.git");
    const removed = await unsetMemoryRemote(AGENT);
    expect(removed).toEqual({
      agentId: AGENT,
      removed: true,
      previousUrl: "https://host/memory.git",
    });
    const status = await getMemoryRemoteStatus(AGENT);
    expect(status.configured).toBe(false);
    expect(status.url).toBeNull();
  });

  test("unset on an unconfigured agent is a no-op, not an error", async () => {
    createMemoryRepo();
    const removed = await unsetMemoryRemote(AGENT);
    expect(removed.removed).toBe(false);
    expect(removed.previousUrl).toBeNull();
  });

  test("set with an initial push reports the bounded result", async () => {
    createMemoryRepo();
    const result = await setMemoryRemote(AGENT, "https://host/repo.git", {
      initialPush: true,
      push: async () => ({
        ok: true,
        url: "https://user:secret@host/repo.git",
        branch: "main",
        output: "pushed",
      }),
    });
    expect(result.initialPush).toMatchObject({
      ok: true,
      branch: "main",
      url: "https://user:***@host/repo.git",
      output: "pushed",
    });
    expect(result.initialPush?.timedOut).toBeUndefined();
  });

  test("an initial push that outlives the wait reports timedOut instead of failing", async () => {
    createMemoryRepo();
    const result = await setMemoryRemote(AGENT, "https://host/repo.git", {
      initialPush: true,
      timeoutMs: 5,
      push: () => new Promise(() => {}),
    });
    expect(result.initialPush?.timedOut).toBe(true);
    expect(result.initialPush?.ok).toBe(false);
    expect(result.initialPush?.output).toContain("still running");
  });

  test("push maps the git result into a redacted summary", async () => {
    const summary = await pushMemoryRemote(AGENT, async () => ({
      ok: false,
      url: "https://user:secret@host/repo.git",
      branch: null,
      output: "fatal: could not read from https://user:secret@host/repo.git",
    }));
    expect(summary.ok).toBe(false);
    expect(summary.branch).toBeNull();
    expect(summary.url).toBe("https://user:***@host/repo.git");
    expect(summary.output).not.toContain("secret");
  });

  test("a push without a configured URL is a failed summary, not a throw", async () => {
    createMemoryRepo();
    const summary = await pushMemoryRemote(AGENT);
    expect(summary.ok).toBe(false);
    expect(summary.branch).toBeNull();
    expect(summary.output).toContain("No memory-repository URL configured");
  });
});
