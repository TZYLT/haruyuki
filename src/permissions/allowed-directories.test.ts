import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  getAllowedShellPathRoots,
  isWithinAllowedDirectories,
  resolveAllowedDirectory,
} from "@/permissions/allowed-paths";
import { checkPermission } from "@/permissions/checker";
import { permissionMode } from "@/permissions/mode";
import { sessionPermissions } from "@/permissions/session";
import type { PermissionRules } from "@/permissions/types";

/**
 * A-01 (U-01): the path boundary is segment-aware, so a sibling directory
 * sharing a string prefix is no longer "inside" the working directory, and
 * `additionalDirectories` entries are expanded before they are compared.
 *
 * `ViewImage` / `ReadLSP` are the tools whose decision actually flips: they are
 * the only members of WORKING_DIRECTORY_TOOLS that are not auto-allowed by the
 * default tool list, so the boundary is what decides allow vs ask. `Read` is
 * auto-allowed either way, so its cases assert the *reason* instead.
 */

const NO_RULES: PermissionRules = { allow: [], deny: [], ask: [] };
const WORKING_DIR = resolve("/Users/test/project");
const SHARED_ENV_DIR = resolve("/Users/test/env-shared");

function rulesWith(dirs: string[]): PermissionRules {
  return { ...NO_RULES, additionalDirectories: dirs };
}

beforeEach(() => {
  permissionMode.setMode("standard");
  process.env.HARUYUKI_TEST_SHARED_DIR = SHARED_ENV_DIR;
});

afterEach(() => {
  permissionMode.reset();
  sessionPermissions.clear();
  delete process.env.HARUYUKI_TEST_SHARED_DIR;
});

describe("working-directory boundary", () => {
  test.each([
    ["ViewImage", "path"],
    ["ReadLSP", "file_path"],
  ])("%s inside the working directory is allowed", (tool, key) => {
    const result = checkPermission(
      tool,
      { [key]: resolve(WORKING_DIR, "docs", "diagram.png") },
      NO_RULES,
      WORKING_DIR,
    );

    expect(result.decision).toBe("allow");
    expect(result.reason).toBe("Within working directory");
  });

  test.each([
    ["ViewImage", "path"],
    ["ReadLSP", "file_path"],
  ])("%s in a sibling prefix directory asks", (tool, key) => {
    // `/Users/test/project-other` starts with `/Users/test/project`; the old
    // bare startsWith() treated it as inside the working directory.
    const result = checkPermission(
      tool,
      { [key]: resolve("/Users/test/project-other", "diagram.png") },
      NO_RULES,
      WORKING_DIR,
    );

    expect(result.decision).toBe("ask");
    expect(result.reason).not.toBe("Within working directory");
  });

  test.each([
    ["ViewImage", "path"],
    ["ReadLSP", "file_path"],
  ])("%s after a '..' escape asks", (tool, key) => {
    const result = checkPermission(
      tool,
      { [key]: resolve(WORKING_DIR, "..", "elsewhere", "diagram.png") },
      NO_RULES,
      WORKING_DIR,
    );

    expect(result.decision).toBe("ask");
  });

  test("Read outside the working directory is not reported as within it", () => {
    const result = checkPermission(
      "Read",
      { file_path: resolve("/Users/test/project-other", "index.ts") },
      NO_RULES,
      WORKING_DIR,
    );

    expect(result.decision).toBe("allow");
    expect(result.reason).toBe("Default behavior for tool");
  });
});

describe("additionalDirectories", () => {
  test("a plain relative entry still works (unchanged behaviour)", () => {
    const result = checkPermission(
      "ViewImage",
      { path: resolve("/Users/test/docs", "api.png") },
      rulesWith(["../docs"]),
      WORKING_DIR,
    );

    expect(result.decision).toBe("allow");
    expect(result.reason).toBe("Within working directory");
  });

  test("a '~' entry is expanded, so the file it names is allowed (D27 relaxation)", () => {
    const shared = resolve(homedir(), "shared");

    const result = checkPermission(
      "ViewImage",
      { path: resolve(shared, "logo.png") },
      rulesWith(["~/shared"]),
      WORKING_DIR,
    );

    expect(result.decision).toBe("allow");
    expect(result.reason).toBe("Within working directory");
  });

  test("a '$VAR' entry is expanded", () => {
    const result = checkPermission(
      "ReadLSP",
      { file_path: resolve(SHARED_ENV_DIR, "lib.ts") },
      rulesWith(["$HARUYUKI_TEST_SHARED_DIR"]),
      WORKING_DIR,
    );

    expect(result.decision).toBe("allow");
    expect(result.reason).toBe("Within working directory");
  });

  test("resolveAllowedDirectory expands instead of prefixing the working directory", () => {
    // Before A-01 this resolved to <workingDirectory>/~/shared — a path that
    // cannot exist, so the configured entry was silently dead.
    const expanded = resolveAllowedDirectory("~/shared", WORKING_DIR);

    expect(expanded).toBe(resolve(homedir(), "shared"));
    expect(expanded.startsWith(WORKING_DIR)).toBe(false);
  });

  test("a sibling of an additional directory is not inside it", () => {
    const result = checkPermission(
      "ViewImage",
      { path: resolve("/Users/test/docs-other", "api.png") },
      rulesWith(["../docs"]),
      WORKING_DIR,
    );

    expect(result.decision).toBe("ask");
  });
});

describe("allowed shell path roots", () => {
  test("the working directory comes first and expansions are absolute", () => {
    const roots = getAllowedShellPathRoots(
      rulesWith(["../docs", "~/shared"]),
      WORKING_DIR,
    );

    expect(roots[0]).toBe(WORKING_DIR);
    expect(roots).toContain(resolve("/Users/test/docs"));
    expect(roots).toContain(resolve(homedir(), "shared"));
  });

  test("duplicate entries collapse to one root", () => {
    const roots = getAllowedShellPathRoots(rulesWith([".", "./"]), WORKING_DIR);

    expect(roots).toEqual([WORKING_DIR]);
  });

  test("no additional directories yields only the working directory", () => {
    expect(getAllowedShellPathRoots(NO_RULES, WORKING_DIR)).toEqual([
      WORKING_DIR,
    ]);
  });
});

describe("isWithinAllowedDirectories", () => {
  test("a relative file path is resolved against the working directory", () => {
    expect(
      isWithinAllowedDirectories("src/index.ts", NO_RULES, WORKING_DIR),
    ).toBe(true);
  });

  test("a sibling prefix path is rejected", () => {
    expect(
      isWithinAllowedDirectories(
        resolve("/Users/test/project-other", "index.ts"),
        NO_RULES,
        WORKING_DIR,
      ),
    ).toBe(false);
  });

  test("a '..' escape is rejected even with additional directories", () => {
    expect(
      isWithinAllowedDirectories(
        resolve(WORKING_DIR, "..", "..", "etc", "passwd"),
        rulesWith(["../docs"]),
        WORKING_DIR,
      ),
    ).toBe(false);
  });
});
