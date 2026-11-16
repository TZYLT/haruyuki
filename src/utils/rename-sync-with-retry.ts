import { renameSync } from "node:fs";
import { rename as renameAsync } from "node:fs/promises";

// A freshly written temp file can be held briefly by antivirus, an indexer or
// Explorer on Windows. Retry those sharing violations only; every other
// platform and every other error is the caller's to handle.
const RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);
const MAX_ATTEMPTS = 10;

/** The backoff before retrying, or `null` when the error must propagate. */
function retryDelayMs(
  error: unknown,
  platform: NodeJS.Platform,
  attempt: number,
): number | null {
  if (platform !== "win32" || attempt >= MAX_ATTEMPTS - 1) return null;
  const code = (error as NodeJS.ErrnoException).code;
  return RETRYABLE.has(code ?? "") ? 10 * (attempt + 1) : null;
}

export function renameSyncWithRetry(
  source: string,
  destination: string,
  platform: NodeJS.Platform = process.platform,
  rename: typeof renameSync = renameSync,
): void {
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      rename(source, destination);
      return;
    } catch (error) {
      const delay = retryDelayMs(error, platform, attempt);
      if (delay === null) throw error;
      Atomics.wait(sleeper, 0, 0, delay);
    }
  }
}

/**
 * The async twin, for stores that already publish through `fs/promises`.
 *
 * The injectable `rename` is typed with `string` paths rather than `PathLike`:
 * every call site passes strings, and a call site that wants to substitute a
 * fake should not have to accept a `URL` it will never receive.
 */
export async function renameAsyncWithRetry(
  source: string,
  destination: string,
  platform: NodeJS.Platform = process.platform,
  rename: (source: string, destination: string) => Promise<void> = renameAsync,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const delay = retryDelayMs(error, platform, attempt);
      if (delay === null) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
