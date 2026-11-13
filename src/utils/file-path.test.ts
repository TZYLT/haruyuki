import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandFilePath } from "@/utils/file-path";

const CWD = join(resolve("."), "fixture-cwd");
const HOME = join(resolve("."), "fixture-home");

describe("expandFilePath", () => {
  test("expands a bare tilde to the injected home directory", () => {
    expect(expandFilePath("~", CWD, { homeDir: HOME })).toBe(HOME);
  });

  test("expands a tilde prefix", () => {
    expect(expandFilePath("~/.zshrc", CWD, { homeDir: HOME })).toBe(
      join(HOME, ".zshrc"),
    );
  });

  test("leaves a tilde that is not a path segment alone", () => {
    // "~other" is another user’s home and "~notes" is a file name — neither is
    // this process’s home directory.
    expect(expandFilePath("~other/dir", CWD, { homeDir: HOME })).toBe(
      resolve(CWD, "~other/dir"),
    );
    expect(expandFilePath("~notes", CWD, { homeDir: HOME })).toBe(
      resolve(CWD, "~notes"),
    );
  });

  test("expands a leading tilde followed by a Windows separator", () => {
    expect(expandFilePath("~\\\\docs", CWD, { homeDir: HOME })).toBe(
      join(HOME, "docs"),
    );
  });

  test("expands $VAR from the injected environment", () => {
    // A substituted value keeps the separator written in the argument (the
    // expansion is textual), so compare through a normalising resolve.
    expect(
      resolve(
        expandFilePath("$WORKSPACE/lib", CWD, {
          env: { WORKSPACE: HOME },
          homeDir: HOME,
        }),
      ),
    ).toBe(resolve(HOME, "lib"));
  });

  test("expands a braced variable from the injected environment", () => {
    expect(
      resolve(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts a literal braced variable, not a template
        expandFilePath("${WORKSPACE}/lib", CWD, {
          env: { WORKSPACE: HOME },
          homeDir: HOME,
        }),
      ),
    ).toBe(resolve(HOME, "lib"));
  });

  test("leaves an unresolved variable in place", () => {
    expect(expandFilePath("$NOT_SET/x", CWD, { env: {}, homeDir: HOME })).toBe(
      resolve(CWD, "$NOT_SET/x"),
    );
  });

  test("resolves an ordinary relative path against the working directory", () => {
    expect(expandFilePath("src/index.ts", CWD, { homeDir: HOME })).toBe(
      resolve(CWD, "src/index.ts"),
    );
  });

  test("keeps an absolute path as written", () => {
    const absolute = join(resolve("."), "elsewhere", "file.ts");
    expect(expandFilePath(absolute, CWD, { homeDir: HOME })).toBe(absolute);
  });

  test("applies tilde and variable expansion in one pass", () => {
    expect(
      expandFilePath("~/$SUB/file.ts", CWD, {
        env: { SUB: "nested" },
        homeDir: HOME,
      }),
    ).toBe(join(HOME, "nested", "file.ts"));
  });

  test("injection keeps the machine’s real home directory out of the result", () => {
    const expanded = expandFilePath("~/x", CWD, { homeDir: HOME });
    expect(expanded).toBe(join(HOME, "x"));
    expect(expanded.startsWith(homedir())).toBe(false);
  });
});
