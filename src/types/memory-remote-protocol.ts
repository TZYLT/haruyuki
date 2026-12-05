/**
 * The optional extra git remote for an agent's memory repository.
 *
 * `/memory remote` has had set/unset/status/push in the TUI for a while; these
 * are the same four operations over the app-server wire. The remote is stored
 * in that agent's memory repository `.git/config`, so every command is
 * per-agent and the repository is never cloned or created here — `set` on an
 * agent without a repository fails with the reason.
 *
 * Output is always redacted: a remote URL may carry a token, and git's own
 * error text can echo an auth header. Redaction happens in the service before a
 * string reaches a response type.
 *
 * `memory_remote_set` configures the remote and does not push. The TUI's
 * `set` validates the new remote with one bounded push; over the wire that is a
 * separate, explicit `memory_remote_push`, so a settings write never performs a
 * network operation as a side effect. A client that wants immediate feedback
 * sends `push` right after `set`.
 */

/** One push attempt, as the wire reports it. */
export interface MemoryRemotePushSummaryWire {
  /** Whether the push itself succeeded. */
  ok: boolean;
  /** The branch pushed, or `null` when nothing was pushed. */
  branch: string | null;
  /** The remote URL, redacted. */
  url: string | null;
  /** The git output (or the reason the push could not start), redacted. */
  output: string;
}

export interface MemoryRemoteSetCommand {
  type: "memory_remote_set";
  /** Echoed back in the response for request correlation. */
  request_id: string;
  agent_id: string;
  /** The git remote URL. Must be non-empty after trimming; 2048 characters max. */
  url: string;
}

export interface MemoryRemoteSetResponseMessage {
  type: "memory_remote_set_response";
  request_id: string;
  agent_id: string;
  success: boolean;
  /** The stored URL, redacted; `null` when the set failed. */
  url: string | null;
  error?: string;
}

export interface MemoryRemoteUnsetCommand {
  type: "memory_remote_unset";
  request_id: string;
  agent_id: string;
}

export interface MemoryRemoteUnsetResponseMessage {
  type: "memory_remote_unset_response";
  request_id: string;
  agent_id: string;
  success: boolean;
  /**
   * `false` when nothing was configured — not an error, and never a throw.
   *
   * Named `cleared` rather than `removed`: the outbound router already reserves
   * `removed` for `update_queue`'s removed-id list, and a boolean there would
   * break frame routing.
   */
  cleared: boolean;
  /** The URL that was removed, redacted; `null` when nothing was configured. */
  previous_url: string | null;
  error?: string;
}

export interface MemoryRemoteStatusCommand {
  type: "memory_remote_status";
  request_id: string;
  agent_id: string;
}

export interface MemoryRemoteStatusResponseMessage {
  type: "memory_remote_status_response";
  request_id: string;
  agent_id: string;
  success: boolean;
  /** Whether a URL is configured. */
  configured: boolean;
  /** The configured URL, redacted; `null` when unset. */
  url: string | null;
  /** Tail of the post-commit push log, redacted; empty when there is none. */
  push_log: string;
  /** Whether the memory directory holds a git repository at all. */
  repo_present: boolean;
  error?: string;
}

export interface MemoryRemotePushCommand {
  type: "memory_remote_push";
  request_id: string;
  agent_id: string;
}

export interface MemoryRemotePushResponseMessage {
  type: "memory_remote_push_response";
  request_id: string;
  agent_id: string;
  success: boolean;
  /**
   * The attempt's summary. `success: true` with `push.ok: false` is a push
   * that ran and was rejected — the reason is in `push.output`. `push` is
   * `null` only when the command itself failed (see `error`).
   */
  push: MemoryRemotePushSummaryWire | null;
  error?: string;
}

export type MemoryRemoteProtocolCommand =
  | MemoryRemoteSetCommand
  | MemoryRemoteUnsetCommand
  | MemoryRemoteStatusCommand
  | MemoryRemotePushCommand;

export type MemoryRemoteProtocolResponseMessage =
  | MemoryRemoteSetResponseMessage
  | MemoryRemoteUnsetResponseMessage
  | MemoryRemoteStatusResponseMessage
  | MemoryRemotePushResponseMessage;
