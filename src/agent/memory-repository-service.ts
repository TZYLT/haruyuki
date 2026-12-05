import { existsSync } from "node:fs";
import { join } from "node:path";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import {
  getMemoryRepositoryUrl,
  type MemoryRepositoryPushResult,
  pushToMemoryRepository,
  readMemoryRepositoryPushLog,
  redactGitAuthInText,
  setMemoryRepositoryUrl,
  unsetMemoryRepositoryUrl,
} from "@/agent/memory-git";

/**
 * The local git remote behind `/memory remote` and the `memory_remote_*` wires.
 *
 * The remote is per-agent repository configuration, not a harness setting: the
 * URL lives in that agent's memory repository `.git/config`. This module is the
 * one place that reads or writes it, so the TUI and the app-server cannot drift
 * on normalization, redaction or the bounded initial push.
 *
 * Everything returned here is safe to print. URLs and git output are redacted
 * on the way out — a remote URL may carry a token, and git's error text may
 * echo the command line that carried an auth header.
 */

/** How long the optional initial push waits before reporting "still running". */
export const MEMORY_REMOTE_INITIAL_PUSH_TIMEOUT_MS = 10_000;

export interface MemoryRemotePushSummary {
  ok: boolean;
  branch: string | null;
  /** The redacted remote URL, when one is configured. */
  url: string | null;
  /** The redacted git output (or the reason the push could not start). */
  output: string;
  /**
   * Set only on the bounded initial push performed by a `set`: the push was
   * still running when the wait expired, so `ok` is `false` without the push
   * having failed.
   */
  timedOut?: boolean;
}

export interface MemoryRemoteStatus {
  agentId: string;
  /** Whether a URL is configured. */
  configured: boolean;
  /** The configured URL, redacted; `null` when unset. */
  url: string | null;
  /** Tail of the post-commit push log, redacted; empty when there is none. */
  pushLog: string;
  /** Whether the memory directory holds a git repository at all. */
  repoPresent: boolean;
}

export interface MemoryRemoteSetResult {
  agentId: string;
  /** The stored URL, redacted. */
  url: string;
  /** The bounded initial push, or `null` when the caller skipped it. */
  initialPush: MemoryRemotePushSummary | null;
}

export interface MemoryRemoteUnsetResult {
  agentId: string;
  removed: boolean;
  /** The URL that was removed, redacted; `null` when nothing was configured. */
  previousUrl: string | null;
}

/**
 * Normalize a user-provided URL: trim, then strip trailing slashes.
 *
 * Git accepts both forms and does not need `.git` forced. The result can still
 * be empty (the caller's job is to refuse that with its own copy).
 */
export function normalizeMemoryRemoteUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

const CREDENTIALED_URL = /(https?:\/\/([^:\s/@]+):([^@\s]+)@)/gi;

/**
 * Redact everything in one string that could carry a credential: `user:token@`
 * in an HTTP(S) remote, git auth headers, and token-shaped values.
 */
export function redactMemoryRemoteUrl(value: string): string {
  const withoutUrlCredentials = value.replace(CREDENTIALED_URL, (match) =>
    match.replace(/:([^:@]+)@$/, ":***@"),
  );
  return redactGitAuthInText(withoutUrlCredentials);
}

function toPushSummary(
  result: MemoryRepositoryPushResult,
): MemoryRemotePushSummary {
  return {
    ok: result.ok,
    branch: result.branch ?? null,
    url: result.url === null ? null : redactMemoryRemoteUrl(result.url),
    output: redactMemoryRemoteUrl(result.output),
  };
}

/** Read the configured URL, the push log and the repository's presence. */
export async function getMemoryRemoteStatus(
  agentId: string,
): Promise<MemoryRemoteStatus> {
  const url = await getMemoryRepositoryUrl(agentId);
  const pushLog = redactMemoryRemoteUrl(
    readMemoryRepositoryPushLog(agentId, 20),
  );
  return {
    agentId,
    configured: url !== null,
    url: url === null ? null : redactMemoryRemoteUrl(url),
    pushLog,
    repoPresent: existsSync(
      join(getScopedMemoryFilesystemRoot(agentId), ".git"),
    ),
  };
}

/**
 * Store the URL, and optionally validate it with one bounded push.
 *
 * The initial push is what tells the user immediately whether their credentials
 * and connectivity work; it is optional because the wire's `set` must not
 * perform a network operation as a side effect of a settings write.
 */
export async function setMemoryRemote(
  agentId: string,
  rawUrl: string,
  options: {
    initialPush?: boolean;
    timeoutMs?: number;
    push?: (agentId: string) => Promise<MemoryRepositoryPushResult>;
  } = {},
): Promise<MemoryRemoteSetResult> {
  const url = normalizeMemoryRemoteUrl(rawUrl);
  await setMemoryRepositoryUrl(agentId, url);
  const displayUrl = redactMemoryRemoteUrl(url);
  if (!options.initialPush) {
    return { agentId, url: displayUrl, initialPush: null };
  }

  const push = options.push ?? pushToMemoryRepository;
  const timeoutMs = options.timeoutMs ?? MEMORY_REMOTE_INITIAL_PUSH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raced = await Promise.race<MemoryRepositoryPushResult | "timeout">([
      push(agentId),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);
    if (raced === "timeout") {
      return {
        agentId,
        url: displayUrl,
        initialPush: {
          ok: false,
          branch: null,
          url: displayUrl,
          output: "The initial push is still running.",
          timedOut: true,
        },
      };
    }
    return { agentId, url: displayUrl, initialPush: toPushSummary(raced) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Remove the configured URL; reports what was configured before. */
export async function unsetMemoryRemote(
  agentId: string,
): Promise<MemoryRemoteUnsetResult> {
  const existing = await getMemoryRepositoryUrl(agentId);
  if (existing === null) {
    return { agentId, removed: false, previousUrl: null };
  }
  await unsetMemoryRepositoryUrl(agentId);
  return {
    agentId,
    removed: true,
    previousUrl: redactMemoryRemoteUrl(existing),
  };
}

/** Force one push now and return its summary. */
export async function pushMemoryRemote(
  agentId: string,
  push: (
    agentId: string,
  ) => Promise<MemoryRepositoryPushResult> = pushToMemoryRepository,
): Promise<MemoryRemotePushSummary> {
  return toPushSummary(await push(agentId));
}
