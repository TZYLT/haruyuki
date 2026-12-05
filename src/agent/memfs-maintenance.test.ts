import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { disableMemfs, resetMemfs, syncMemfs } from "@/agent/memfs-maintenance";
import type { InitializeLocalMemoryRepoParams } from "@/agent/memory-git";
import { getLocalBackendMemoryFilesystemRoot } from "@/backend/local/paths";
import { settingsManager } from "@/settings-manager";

/**
 * The local MemFS maintenance services behind the three wires.
 *
 * The fixture is a real git repository created without the engine's hooks: the
 * questions here are what disable/sync/reset do to a repository, not whether
 * `git commit` can execute a hook on this host. The repository initializer is
 * injected wherever the real one would install hooks, and the failure case
 * asserts the contract that matters most — a failed reset still reports both
 * the current repository path and the verified backup.
 */

const AGENT = "agent-memfs-maintenance";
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

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** A real repository with one commit and one uncommitted file. */
function createMemoryRepo(): string {
  const dir = memoryDir();
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  writeFileSync(join(dir, "MEMORY.md"), "root index\n");
  git(dir, ["add", "MEMORY.md"]);
  git(dir, [
    "-c",
    "user.name=Memfs Test",
    "-c",
    "user.email=memfs@example.test",
    "commit",
    "-q",
    "-m",
    "initialize memory",
  ]);
  return dir;
}

beforeEach(async () => {
  testHome = mkdtempSync(join(tmpdir(), "hryk-memfs-maintenance-home-"));
  storageDir = mkdtempSync(join(tmpdir(), "hryk-memfs-maintenance-store-"));
  process.env.HOME = testHome;
  process.env.HARUYUKI_HOME = testHome;
  process.env.LETTA_LOCAL_BACKEND_DIR = storageDir;
  // The memory root resolver reads this at call time; without it the service
  // would address the API-backend agent tree instead of the local one.
  process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL = "1";
  await settingsManager.reset();
  await settingsManager.initialize();
});

afterEach(async () => {
  await settingsManager.reset();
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

describe("disableMemfs", () => {
  test("turns the setting off and keeps every file and commit", async () => {
    const dir = createMemoryRepo();
    writeFileSync(join(dir, "notes.md"), "kept\n");
    settingsManager.setMemfsEnabled(AGENT, true);

    const result = await disableMemfs(AGENT);

    expect(result.memoryDirectory).toBe(dir);
    expect(result.filesKept).toBe(2);
    expect(result.gitHistoryKept).toBe(true);
    expect(result.commitsKept).toBe(1);
    expect(result.unavailable.map((feature) => feature.feature)).toEqual([
      "reflection",
      "memory_sync",
    ]);
    expect(settingsManager.isMemfsEnabled(AGENT)).toBe(false);
    // Nothing was deleted on the way out.
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe("root index\n");
    expect(existsSync(join(dir, ".git"))).toBe(true);
  });

  test("reports zero kept files for an agent that never had a repository", async () => {
    settingsManager.setMemfsEnabled(AGENT, true);
    const result = await disableMemfs(AGENT);
    expect(result.filesKept).toBe(0);
    expect(result.gitHistoryKept).toBe(false);
    expect(result.commitsKept).toBeNull();
    expect(settingsManager.isMemfsEnabled(AGENT)).toBe(false);
  });
});

describe("syncMemfs", () => {
  test("validates an existing repository without changing it", async () => {
    const dir = createMemoryRepo();
    const head = git(dir, ["rev-parse", "HEAD"]).trim();

    const result = await syncMemfs(AGENT);

    expect(result.repoPresent).toBe(true);
    expect(result.initialized).toBe(false);
    expect(result.head).toBe(head);
    expect(result.branch).toBe("main");
    expect(result.commits).toBe(1);
    expect(result.dirtyFiles).toBe(0);
    expect(result.problems).toEqual([]);
    expect(git(dir, ["rev-parse", "HEAD"]).trim()).toBe(head);
  });

  test("counts uncommitted files instead of failing", async () => {
    const dir = createMemoryRepo();
    writeFileSync(join(dir, "pending.md"), "not committed\n");
    const result = await syncMemfs(AGENT);
    expect(result.dirtyFiles).toBe(1);
    expect(result.problems).toEqual([]);
  });

  test("creates the repository when it is missing and says so", async () => {
    const calls: InitializeLocalMemoryRepoParams[] = [];
    const result = await syncMemfs(AGENT, {
      initializeRepo: async (params) => {
        calls.push(params);
        mkdirSync(join(params.memoryDir, ".git"), { recursive: true });
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.agentId).toBe(AGENT);
    expect(result.initialized).toBe(true);
    expect(result.repoPresent).toBe(true);
    expect(result.head).toBeNull();
    expect(result.commits).toBe(0);
    // A repository without a HEAD is normal right after creation; it is reported,
    // not treated as a failed sync.
    expect(result.problems).toContain("the repository has no commits yet");
  });
});

describe("resetMemfs", () => {
  test("backs the tree up before replacing it and returns both paths", async () => {
    const dir = createMemoryRepo();
    writeFileSync(join(dir, "notes.md"), "old notes\n");
    const initializeCalls: InitializeLocalMemoryRepoParams[] = [];
    const initializeRepo = async (params: InitializeLocalMemoryRepoParams) => {
      initializeCalls.push(params);
      mkdirSync(join(params.memoryDir, ".git"), { recursive: true });
      writeFileSync(join(params.memoryDir, "MEMORY.md"), "fresh index\n");
    };

    const result = await resetMemfs(AGENT, { initializeRepo });

    if ("error" in result) throw new Error(result.error);
    expect(initializeCalls).toHaveLength(1);
    expect(result.initialized).toBe(true);
    expect(result.backedUp).toBe(true);
    expect(result.filesRemoved).toBe(2);
    expect(result.memoryDirectory).toBe(dir);
    expect(result.backupPath).not.toBeNull();
    // The backup is a real, recoverable tree, git history included.
    const backupPath = result.backupPath ?? "";
    expect(readFileSync(join(backupPath, "notes.md"), "utf8")).toBe(
      "old notes\n",
    );
    expect(existsSync(join(backupPath, ".git"))).toBe(true);
    // … and the live tree is the fresh one.
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe("fresh index\n");
    expect(existsSync(join(dir, "notes.md"))).toBe(false);
  });

  test("an empty memory directory is initialized without a backup", async () => {
    const calls: InitializeLocalMemoryRepoParams[] = [];
    const result = await resetMemfs(AGENT, {
      initializeRepo: async (params) => {
        calls.push(params);
      },
    });
    if ("error" in result) throw new Error(result.error);
    expect(calls).toHaveLength(1);
    expect(result.backupPath).toBeNull();
    expect(result.backedUp).toBe(false);
    expect(result.filesRemoved).toBe(0);
    expect(result.initialized).toBe(true);
  });

  test("a failed re-initialization reports the repository and the backup, never overwrites silently", async () => {
    const dir = createMemoryRepo();
    writeFileSync(join(dir, "notes.md"), "old notes\n");

    const result = await resetMemfs(AGENT, {
      initializeRepo: async () => {
        throw new Error("fresh repository could not be created");
      },
    });

    if (!("error" in result)) throw new Error("expected a failure");
    expect(result.error).toBe("fresh repository could not be created");
    expect(result.memoryDirectory).toBe(dir);
    expect(result.backupPath).not.toBeNull();
    // The old content is still reachable at the reported location even though
    // the live working tree was already cleared for the fresh repository.
    expect(
      readFileSync(join(result.backupPath ?? "", "MEMORY.md"), "utf8"),
    ).toBe("root index\n");
    expect(existsSync(join(result.backupPath ?? "", ".git"))).toBe(true);
  });
});
