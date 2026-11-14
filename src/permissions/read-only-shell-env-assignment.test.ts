import { describe, expect, test } from "bun:test";
import { isReadOnlyShellCommand } from "@/permissions/read-only-shell";

/**
 * U-03: a prefixed assignment runs the command with a modified environment, so
 * it can never be treated as read-only. The first group is the security
 * assertions; the second pins that ordinary `env` reads still pass; the third
 * covers the A-03 review's option-shape edges (an assignment is refused no
 * matter which option switches precede it, including after `--`).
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

  test("an assignment after an option switch is still refused", () => {
    expect(isReadOnlyShellCommand("env -u X A=1 cat")).toBe(false);
    expect(isReadOnlyShellCommand("env -i -u X A=1 cat")).toBe(false);
    expect(isReadOnlyShellCommand("env -u VAR LD_PRELOAD=/tmp/x cat")).toBe(
      false,
    );
  });

  test("an assignment after -- is still refused", () => {
    expect(isReadOnlyShellCommand("env -- A=1 cat")).toBe(false);
    expect(isReadOnlyShellCommand("env -i -- A=1 cat")).toBe(false);
  });

  test("switch-only options stay read-only", () => {
    expect(isReadOnlyShellCommand("env -0 cat file.txt")).toBe(true);
    expect(isReadOnlyShellCommand("env --null cat file.txt")).toBe(true);
    expect(
      isReadOnlyShellCommand("env --ignore-environment cat file.txt"),
    ).toBe(true);
  });
});
