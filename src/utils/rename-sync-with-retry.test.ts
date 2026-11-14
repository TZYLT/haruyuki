import { describe, expect, test } from "bun:test";
import {
  renameAsyncWithRetry,
  renameSyncWithRetry,
} from "./rename-sync-with-retry";

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

/** A rename that throws `error` for its first `failures` calls. */
function failingRename(failures: number, error: NodeJS.ErrnoException) {
  let calls = 0;
  return {
    calls: () => calls,
    rename: () => {
      calls += 1;
      if (calls <= failures) throw error;
    },
  };
}

/** The async entry point takes an async rename; wrap the shared fake. */
function asAsyncRename(rename: () => void): () => Promise<void> {
  return async () => {
    rename();
  };
}

describe("renameSyncWithRetry", () => {
  test("retries three transient Windows failures and then publishes", () => {
    const error = errno("EPERM");
    const fake = failingRename(3, error);

    expect(() =>
      renameSyncWithRetry("temp", "dest", "win32", fake.rename),
    ).not.toThrow();
    expect(fake.calls()).toBe(4);
  });

  test("each retryable code is retried, not just EPERM", () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      const fake = failingRename(1, errno(code));
      expect(() =>
        renameSyncWithRetry("temp", "dest", "win32", fake.rename),
      ).not.toThrow();
      expect(fake.calls()).toBe(2);
    }
  });

  test("off Windows the first failure is thrown without a retry", () => {
    const error = errno("EPERM");
    const fake = failingRename(1, error);

    expect(() =>
      renameSyncWithRetry("temp", "dest", "linux", fake.rename),
    ).toThrow(error);
    expect(fake.calls()).toBe(1);
  });

  test("a non-retryable error is thrown at once on Windows", () => {
    const error = errno("ENOENT");
    const fake = failingRename(1, error);

    expect(() =>
      renameSyncWithRetry("temp", "dest", "win32", fake.rename),
    ).toThrow(error);
    expect(fake.calls()).toBe(1);
  });

  test("gives up after ten attempts", () => {
    const error = errno("EBUSY");
    const fake = failingRename(Number.POSITIVE_INFINITY, error);

    expect(() =>
      renameSyncWithRetry("temp", "dest", "win32", fake.rename),
    ).toThrow(error);
    expect(fake.calls()).toBe(10);
  });
});

describe("renameAsyncWithRetry", () => {
  test("retries three transient Windows failures and then publishes", async () => {
    const error = errno("EPERM");
    const fake = failingRename(3, error);

    await expect(
      renameAsyncWithRetry("temp", "dest", "win32", asAsyncRename(fake.rename)),
    ).resolves.toBeUndefined();
    expect(fake.calls()).toBe(4);
  });

  test("off Windows the first failure is thrown without a retry", async () => {
    const error = errno("EPERM");
    const fake = failingRename(1, error);

    await expect(
      renameAsyncWithRetry("temp", "dest", "linux", asAsyncRename(fake.rename)),
    ).rejects.toThrow(error);
    expect(fake.calls()).toBe(1);
  });

  test("a non-retryable error is thrown at once on Windows", async () => {
    const error = errno("ENOENT");
    const fake = failingRename(1, error);

    await expect(
      renameAsyncWithRetry("temp", "dest", "win32", asAsyncRename(fake.rename)),
    ).rejects.toThrow(error);
    expect(fake.calls()).toBe(1);
  });
});
