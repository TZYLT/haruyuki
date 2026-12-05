/**
 * Local MemFS maintenance commands for the app-server protocol.
 *
 * `enable_memfs` was the only memfs wire: a client could turn memory on, but
 * could not turn it off, check the local repository, or start over. These
 * three commands are the missing half, and each one keeps the repository
 * recoverable:
 *
 * - `disable_memfs` only flips the per-agent setting. Files and git history
 *   stay on disk, and the response names the runs that now refuse with their
 *   reason.
 * - `sync_memfs` validates the local git repository (creating it when it is
 *   missing) and reports its position. It never contacts a remote.
 * - `reset_memfs` copies the tree to a backup directory, verifies the copy,
 *   and only then replaces the working tree. A failure answers with the
 *   current repository path and the actual backup location.
 *
 * The shapes are additive and live in their own module so the pinned
 * `protocol_v2.ts` only grows by the union entries.
 */

/** A feature that is unavailable while the agent's MemFS setting is off. */
export interface MemfsUnavailableFeature {
  /** Stable identifier a client can branch on. */
  feature: "reflection" | "memory_sync";
  /** Why the feature needs the memory repository. */
  reason: string;
}

export interface DisableMemfsCommand {
  type: "disable_memfs";
  /** Echoed back in the response for request correlation. */
  request_id: string;
  /** The agent whose MemFS setting to turn off. */
  agent_id: string;
}

export interface DisableMemfsResponseMessage {
  type: "disable_memfs_response";
  request_id: string;
  agent_id: string;
  success: boolean;
  /**
   * The memory directory that was left in place, or `null` when the path could
   * not be resolved (the `error` says why).
   */
  memory_directory: string | null;
  /** Regular files still present in the working tree (`.git` excluded). */
  files_kept: number;
  /** Whether the git repository is still on disk. */
  git_history_kept: boolean;
  /** Commits still reachable from HEAD; `null` when the repository has no HEAD. */
  commits_kept: number | null;
  /**
   * What stops working now, each with the gate's own reason. Empty only on a
   * failed call.
   */
  unavailable: MemfsUnavailableFeature[];
  error?: string;
}

export interface SyncMemfsCommand {
  type: "sync_memfs";
  request_id: string;
  agent_id: string;
}

export interface SyncMemfsResponseMessage {
  type: "sync_memfs_response";
  request_id: string;
  agent_id: string;
  success: boolean;
  memory_directory: string | null;
  /** Whether a git repository exists after the sync. */
  repo_present: boolean;
  /** Whether the sync had to create the repository. */
  initialized: boolean;
  /** HEAD revision, or `null` when there is none. */
  head: string | null;
  /** Current branch, or `null` when HEAD is detached or absent. */
  branch: string | null;
  /** Uncommitted paths counted from `git status --porcelain`. */
  dirty_files: number;
  /** Commits reachable from HEAD. */
  commits: number;
  /**
   * Findings that do not fail the call but a client should render: no commits
   * yet, a detached HEAD, or a failed status read. Empty means the repository
   * is in a normal state.
   */
  problems: string[];
  error?: string;
}

export interface ResetMemfsCommand {
  type: "reset_memfs";
  /** Echoed back in the response for request correlation. */
  request_id: string;
  /**
   * The agent whose memory to reset.
   *
   * This is destructive by intent: the handler archives the tree before it
   * replaces it, so a client should still ask the user first. The protocol has
   * no "dry run" flag — the returned `backup_path` is the recovery path.
   */
  agent_id: string;
}

export interface ResetMemfsResponseMessage {
  type: "reset_memfs_response";
  request_id: string;
  agent_id: string;
  success: boolean;
  /**
   * The memory directory now in use. Populated on failure too, together with
   * `backup_path`, so a client can tell the user where both states are.
   */
  memory_directory: string | null;
  /**
   * The verified backup of the previous tree, or `null` when the tree was
   * empty. On failure this is the actual location of whatever copy exists.
   */
  backup_path: string | null;
  /** Whether a backup was taken (false only when there was nothing to copy). */
  backed_up: boolean;
  /** Working-tree files the reset replaced. */
  files_removed: number;
  /** Whether a fresh repository was initialized. */
  initialized: boolean;
  error?: string;
}

export type MemfsProtocolCommand =
  | DisableMemfsCommand
  | SyncMemfsCommand
  | ResetMemfsCommand;

export type MemfsProtocolResponseMessage =
  | DisableMemfsResponseMessage
  | SyncMemfsResponseMessage
  | ResetMemfsResponseMessage;
