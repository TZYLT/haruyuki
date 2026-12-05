import {
  cpSync,
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import { initializeLocalMemoryRepo, runGit } from "@/agent/memory-git";
import { settingsManager } from "@/settings-manager";

/**
 * Local MemFS maintenance behind the `disable_memfs`, `sync_memfs` and
 * `reset_memfs` wires.
 *
 * The three operations share one rule: the memory repository is never treated
 * as disposable. `disable` changes only the per-agent setting and leaves every
 * file and commit in place; `sync` validates the local repository without
 * contacting any remote; `reset` makes a verified, recoverable copy before it
 * replaces the working tree, and reports both locations when a step fails.
 *
 * Nothing here pushes, pulls or fetches. That is deliberate: the maintenance
 * commands are local-repository operations, and a failure caused by a remote
 * belongs to the remote-push command, not to a reset the user asked for.
 */

/** A feature that stops working for an agent while MemFS is disabled. */
export interface MemfsDependentFeature {
  /** Stable identifier a client can branch on. */
  feature: "reflection" | "memory_sync";
  /** Why the feature needs the memory repository. */
  reason: string;
}

/**
 * What a disabled agent loses, each entry anchored in the gate that enforces it.
 *
 * Memory *files* stay readable: the protocol's file reads look at the checkout,
 * not at this setting. What stops is everything that maintains or writes the
 * repository on the agent's behalf.
 */
export const MEMFS_DEPENDENT_FEATURES: readonly MemfsDependentFeature[] = [
  {
    feature: "reflection",
    reason:
      "reflection runs need the memory repository and are declined with memfs_disabled",
  },
  {
    feature: "memory_sync",
    reason: "the post-turn memory git sync is skipped while memfs is disabled",
  },
];

export interface DisableMemfsResult {
  memoryDirectory: string;
  /** Regular files still present in the working tree (`.git` excluded). */
  filesKept: number;
  /** Whether a git repository is still on disk. */
  gitHistoryKept: boolean;
  /** Commits still reachable from HEAD, or `null` when there is no HEAD. */
  commitsKept: number | null;
  /** Every feature that is now unavailable, with its reason. */
  unavailable: MemfsDependentFeature[];
}

export interface SyncMemfsResult {
  memoryDirectory: string;
  /** Whether the directory holds a git repository after the sync. */
  repoPresent: boolean;
  /** Whether the sync had to create the repository. */
  initialized: boolean;
  head: string | null;
  branch: string | null;
  /** Uncommitted paths reported by `git status --porcelain`. */
  dirtyFiles: number;
  /** Commits reachable from HEAD. */
  commits: number;
  /** Validation findings that are not fatal but the client should see. */
  problems: string[];
}

export interface ResetMemfsResult {
  memoryDirectory: string;
  /** Verified copy of the previous tree, or `null` when there was nothing. */
  backupPath: string | null;
  /** Whether a backup was taken (false only when the tree was empty). */
  backedUp: boolean;
  /** Working-tree files that were replaced by the reset. */
  filesRemoved: number;
  /** Whether the reset created a fresh repository. */
  initialized: boolean;
}

export interface ResetMemfsFailure {
  memoryDirectory: string;
  /** The actual backup location when the copy existed, even if unverified. */
  backupPath: string | null;
  error: string;
}

/**
 * Test seams. Production callers omit them and get the real repository
 * initializer; a test that cannot run git hooks injects a fake instead of
 * mocking the module.
 */
export interface MemfsMaintenanceDeps {
  initializeRepo?: typeof initializeLocalMemoryRepo;
}

function memoryDirectory(agentId: string): string {
  return getScopedMemoryFilesystemRoot(agentId);
}

/** Directory-aware file count: regular files only, minus the git directory. */
function countWorkingFiles(directory: string): number {
  let total = 0;
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      total += countWorkingFiles(full);
    } else if (entry.isFile()) {
      total += 1;
    }
  }
  return total;
}

/** File count and total byte size of a tree, git directory included. */
function treeFootprint(directory: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return { files, bytes };
  }
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = treeFootprint(full);
      files += nested.files;
      bytes += nested.bytes;
    } else if (entry.isFile()) {
      files += 1;
      try {
        bytes += statSync(full).size;
      } catch {
        // A file that vanished between the listing and the stat is still one
        // entry; its size contribution is simply unknown.
      }
    }
  }
  return { files, bytes };
}

async function revCount(memoryDir: string): Promise<number | null> {
  try {
    const { stdout } = await runGit(memoryDir, ["rev-list", "--count", "HEAD"]);
    const count = Number.parseInt(stdout.trim(), 10);
    return Number.isSafeInteger(count) ? count : null;
  } catch {
    return null;
  }
}

async function headRevision(memoryDir: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(memoryDir, ["rev-parse", "HEAD"]);
    const head = stdout.trim();
    return head.length > 0 ? head : null;
  } catch {
    return null;
  }
}

async function headBranch(memoryDir: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(memoryDir, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ]);
    const branch = stdout.trim();
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

/**
 * Turn the setting off and describe what is kept.
 *
 * The files and the git history stay where they are — disabling is a
 * per-agent switch, not a delete. The returned `unavailable` list names the
 * features whose own gates refuse to run without the repository, so a client
 * can say *what* stopped instead of only "off".
 */
export async function disableMemfs(
  agentId: string,
): Promise<DisableMemfsResult> {
  const memoryDir = memoryDirectory(agentId);
  const filesKept = countWorkingFiles(memoryDir);
  const gitHistoryKept = existsSync(join(memoryDir, ".git"));
  const commitsKept = gitHistoryKept ? await revCount(memoryDir) : null;
  settingsManager.setMemfsEnabled(agentId, false);
  return {
    memoryDirectory: memoryDir,
    filesKept,
    gitHistoryKept,
    commitsKept,
    unavailable: MEMFS_DEPENDENT_FEATURES.map((feature) => ({ ...feature })),
  };
}

/**
 * Validate — and, when absent, create — the local repository.
 *
 * This is the local half of what the TUI calls memfs sync: it makes sure the
 * checkout exists and is a usable git repository, reports its position, and
 * never talks to a remote. Findings that do not stop the report (no commits
 * yet, detached HEAD, a dirty tree) are returned as data, not as an error.
 */
export async function syncMemfs(
  agentId: string,
  deps: MemfsMaintenanceDeps = {},
): Promise<SyncMemfsResult> {
  const memoryDir = memoryDirectory(agentId);
  const problems: string[] = [];
  let initialized = false;

  if (!existsSync(join(memoryDir, ".git"))) {
    await (deps.initializeRepo ?? initializeLocalMemoryRepo)({
      memoryDir,
      agentId,
      files: [],
    });
    initialized = true;
  }

  const repoPresent = existsSync(join(memoryDir, ".git"));
  if (!repoPresent) {
    problems.push("no git repository at the memory directory");
  }

  let commits = 0;
  let head: string | null = null;
  let branch: string | null = null;
  let dirtyFiles = 0;

  if (repoPresent) {
    const count = await revCount(memoryDir);
    commits = count ?? 0;
    head = await headRevision(memoryDir);
    branch = await headBranch(memoryDir);
    if (head === null) {
      problems.push("the repository has no commits yet");
    }
    if (head !== null && branch === null) {
      problems.push("HEAD is detached; check out a branch before using it");
    }
    try {
      const { stdout } = await runGit(memoryDir, ["status", "--porcelain"]);
      dirtyFiles = stdout
        .split("\n")
        .filter((line) => line.trim().length > 0).length;
    } catch (error) {
      problems.push(
        `git status failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    memoryDirectory: memoryDir,
    repoPresent,
    initialized,
    head,
    branch,
    dirtyFiles,
    commits,
    problems,
  };
}

function backupDirectory(memoryDir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = join(memoryDir, "..", "memory-reset-backups", stamp);
  let candidate = base;
  let attempt = 1;
  // Two resets inside the same millisecond must not share a directory: the
  // second one would otherwise read the first one's backup as its own.
  while (existsSync(candidate)) {
    candidate = `${base}-${attempt}`;
    attempt += 1;
  }
  return candidate;
}

/** Recursively copy the tree and prove the copy before anything is removed. */
function copyAndVerify(
  memoryDir: string,
  backupDir: string,
): { ok: boolean; reason?: string } {
  try {
    mkdirSync(backupDir, { recursive: true });
    cpSync(memoryDir, backupDir, { recursive: true, force: true });
  } catch (error) {
    return {
      ok: false,
      reason: `backup copy failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const source = treeFootprint(memoryDir);
  const copy = treeFootprint(backupDir);
  if (source.files !== copy.files || source.bytes !== copy.bytes) {
    return {
      ok: false,
      reason: `backup verification failed: ${copy.files}/${source.files} files, ${copy.bytes}/${source.bytes} bytes`,
    };
  }
  return { ok: true };
}

/**
 * Replace the memory working tree with a fresh repository, after a verified
 * backup.
 *
 * Ordering is the contract: copy, verify, and only then remove. A failure at
 * any step answers with both the current repository path and the actual backup
 * location and leaves the working tree alone — the command never overwrites a
 * repository it could not archive first.
 */
export async function resetMemfs(
  agentId: string,
  deps: MemfsMaintenanceDeps = {},
): Promise<ResetMemfsResult | ResetMemfsFailure> {
  const memoryDir = memoryDirectory(agentId);
  const initialize = deps.initializeRepo ?? initializeLocalMemoryRepo;
  const hasAnything = (() => {
    try {
      return readdirSync(memoryDir).length > 0;
    } catch {
      return false;
    }
  })();

  if (!hasAnything) {
    await initialize({ memoryDir, agentId, files: [] });
    return {
      memoryDirectory: memoryDir,
      backupPath: null,
      backedUp: false,
      filesRemoved: 0,
      initialized: true,
    };
  }

  const backupDir = backupDirectory(memoryDir);
  const copied = copyAndVerify(memoryDir, backupDir);
  if (!copied.ok) {
    return {
      memoryDirectory: memoryDir,
      backupPath: existsSync(backupDir) ? backupDir : null,
      error: copied.reason ?? "backup failed",
    };
  }

  const filesRemoved = countWorkingFiles(memoryDir);
  try {
    rmSync(memoryDir, { recursive: true, force: true });
    mkdirSync(memoryDir, { recursive: true });
    await initialize({ memoryDir, agentId, files: [] });
  } catch (error) {
    return {
      memoryDirectory: memoryDir,
      backupPath: backupDir,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return {
    memoryDirectory: memoryDir,
    backupPath: backupDir,
    backedUp: true,
    filesRemoved,
    initialized: true,
  };
}
