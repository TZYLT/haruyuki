import { describe, expect, test } from "bun:test";
import { isReadOnlyShellCommand } from "@/permissions/read-only-shell";

/**
 * U-03: a prefixed assignment runs the command with a modified environment, so
 * it can never be treated as read-only. Cases 1-4 are the security assertions;
 * cases 5-7 pin that ordinary `env` reads still pass.
 */
describe("env prefixed assignments are not read-only", () => {
  test("env LD_PRELOAD=… is not read-only", () => {
    expect(
      isReadOnlyShellCommand("env LD_PRELOAD=/tmp/evil.so cat notes.txt"),
    ).toBe(false);
  });

  test("env A=1 cat is not read-only", () => {
    expect(isReadOnlyShellCommand("env A=1 cat")).toBe(false);
  });

  test("env -i A=1 cat is not read-only", () => {
    expect(isReadOnlyShellCommand("env -i A=1 cat")).toBe(false);
  });

  test("env A=1 bash -c 'cat' is not read-only", () => {
    expect(isReadOnlyShellCommand("env A=1 bash -c 'cat'")).toBe(false);
  });

  test("env cat file is still read-only", () => {
    expect(isReadOnlyShellCommand("env cat file.txt")).toBe(true);
  });

  test("env -u VAR cat file is still read-only", () => {
    expect(isReadOnlyShellCommand("env -u VAR cat file.txt")).toBe(true);
  });

  test("env --help is still read-only", () => {
    expect(isReadOnlyShellCommand("env --help")).toBe(true);
  });
});
