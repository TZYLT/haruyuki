import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, posix, win32 } from "node:path";

/**
 * Retries after the first rename attempt, for the two Windows failure modes a
 * reader can cause (EBUSY / EPERM). The task contract is "retry 3 times, 50 ms
 * apart", so a hard failure costs at most 150 ms during startup.
 */
export const WS_URL_FILE_RENAME_RETRIES = 3;
export const WS_URL_FILE_RETRY_DELAY_MS = 50;

/** What `--ws-url-file` publishes. Deliberately carries no credential. */
export interface WsUrlFileContents {
  url: string;
  controlUrl: string;
  pid: number;
  started: string;
}

/** Injected seams; production uses the real filesystem. */
export interface WriteListeningFileOptions {
  rename?: (temporaryPath: string, targetPath: string) => void;
  sleep?: (ms: number) => void;
  /** Retries after the first attempt; defaults to WS_URL_FILE_RENAME_RETRIES. */
  retries?: number;
  retryDelayMs?: number;
}

/**
 * MSYS / Git Bash rewrites `C:\tmp\a.json` to `/c/tmp/a.json` when it passes
 * arguments to a native process. `node:path`'s win32 `isAbsolute` accepts that
 * shape (it is root-relative), so it has to be caught *before* the absolute
 * check, or the file would land under `<current drive>:\c\tmp`.
 */
const MSYS_DRIVE_PATH = /^\/cygdrive\/([a-zA-Z])(\/|$)/;
const MSYS_ROOTED_PATH = /^\/([a-zA-Z])(\/|$)/;

function msysWindowsPath(rawPath: string): string | null {
  const drive = MSYS_DRIVE_PATH.exec(rawPath) ?? MSYS_ROOTED_PATH.exec(rawPath);
  if (!drive) return null;
  const letter = (drive[1] ?? "").toUpperCase();
  const rest = rawPath.slice(drive[0].length - (drive[2] ? 1 : 0));
  return `${letter}:\\${rest.replace(/^\/+/, "").replace(/\//g, "\\")}`;
}

/**
 * Resolve the `--ws-url-file` argument to an absolute path.
 *
 * Relative paths are rejected rather than resolved against the cwd: the file is
 * read by a different process (the desktop client), whose cwd is unrelated.
 */
export function resolveWsUrlFilePath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("--ws-url-file requires a non-empty path");
  }

  if (platform === "win32") {
    const suggested = msysWindowsPath(trimmed);
    if (suggested) {
      throw new Error(
        `--ws-url-file received the MSYS path "${trimmed}"; pass a Windows path instead, e.g. "${suggested}"`,
      );
    }
    if (!win32.isAbsolute(trimmed)) {
      throw new Error(
        `--ws-url-file requires an absolute path; received "${trimmed}"`,
      );
    }
    return win32.resolve(trimmed);
  }

  if (!posix.isAbsolute(trimmed)) {
    throw new Error(
      `--ws-url-file requires an absolute path; received "${trimmed}"`,
    );
  }

  return posix.resolve(trimmed);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isRetryableRenameError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EBUSY" || code === "EPERM";
}

function defaultSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Absent is the outcome we want; anything else is not worth failing a
    // shutdown path over.
  }
}

/** Paths written by this process and not yet removed. */
const liveListeningFiles = new Set<string>();
let exitCleanupInstalled = false;

/**
 * Remove every file this process published. Safe to call more than once and
 * safe to call from `process.on("exit")`: it never throws and an already
 * removed path is a no-op.
 */
export function removeAllListeningFilesForProcessExit(): void {
  for (const path of [...liveListeningFiles]) {
    removeListeningFile(path);
  }
}

/**
 * Idempotent, non-throwing removal of one published file. The exit hook and the
 * three shutdown paths all run it, so it must tolerate being called twice.
 *
 * It removes only what this process published. `--ws-url-file` takes an
 * absolute path the user chose, and the startup-failure path calls this even
 * when no write happened: unlinking unconditionally there would delete a file
 * this process never created. Membership in the set is also what makes a
 * second call a no-op rather than a second unlink.
 */
export function removeListeningFile(targetPath: string): void {
  if (!liveListeningFiles.delete(targetPath)) return;
  safeUnlink(targetPath);
}

/** Install the `exit` safety net once (same shape as monitor.ts). */
export function installWsUrlFileExitCleanup(): void {
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  process.once("exit", removeAllListeningFilesForProcessExit);
}

/**
 * Publish `contents` at `targetPath` atomically.
 *
 * Written to a sibling temp file first, then renamed over the target, so a
 * reader never observes a half-written JSON file. The rename is retried on the
 * two Windows codes that can accompany a reader holding the old file open.
 */
export function writeListeningFile(
  targetPath: string,
  contents: WsUrlFileContents,
  options: WriteListeningFileOptions = {},
): void {
  const rename = options.rename ?? renameSync;
  const sleep = options.sleep ?? defaultSleep;
  const retries = options.retries ?? WS_URL_FILE_RENAME_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? WS_URL_FILE_RETRY_DELAY_MS;
  const temporaryPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;

  mkdirSync(dirname(targetPath), { recursive: true });
  try {
    writeFileSync(
      temporaryPath,
      `${JSON.stringify(contents, null, 2)}\n`,
      "utf8",
    );

    for (let retry = 0; ; retry += 1) {
      try {
        rename(temporaryPath, targetPath);
        break;
      } catch (error) {
        if (!isRetryableRenameError(error) || retry >= retries) {
          throw error;
        }
        sleep(retryDelayMs);
      }
    }
  } catch (error) {
    // A failed write or rename must not leave a half-written sibling behind:
    // the directory belongs to the user, and a `.tmp` next to listening.json
    // would outlive the failure.
    safeUnlink(temporaryPath);
    throw error;
  }

  liveListeningFiles.add(targetPath);
}
