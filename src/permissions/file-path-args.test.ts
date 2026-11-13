import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { checkPermission } from "@/permissions/checker";
import {
  expandPathArgs,
  redactPathSecrets,
} from "@/permissions/file-path-args";
import { permissionMode } from "@/permissions/mode";
import { sessionPermissions } from "@/permissions/session";

const CWD = join(resolve("."), "fixture-cwd");
const HOME = join(resolve("."), "fixture-home");
const OPTIONS = {
  homeDir: HOME,
  env: { WORKSPACE: HOME } as NodeJS.ProcessEnv,
};

describe("expandPathArgs", () => {
  test("expands file_path on Read", () => {
    const args = expandPathArgs(
      "Read",
      { file_path: "~/.zshrc" },
      CWD,
      OPTIONS,
    );
    expect(args.file_path).toBe(join(HOME, ".zshrc"));
  });

  test("expands path on a directory tool", () => {
    const args = expandPathArgs("LS", { path: "$WORKSPACE/src" }, CWD, OPTIONS);
    expect(resolve(String(args.path))).toBe(resolve(HOME, "src"));
  });

  test("expands notebook_path so all three keys converge", () => {
    const args = expandPathArgs(
      "Edit",
      { notebook_path: "~/nb.ipynb" },
      CWD,
      OPTIONS,
    );
    expect(args.notebook_path).toBe(join(HOME, "nb.ipynb"));
  });

  test("expands a brace-form variable", () => {
    const args = expandPathArgs(
      "Grep",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts a literal braced variable, not a template
      { path: "${WORKSPACE}/src" },
      CWD,
      OPTIONS,
    );
    expect(resolve(String(args.path))).toBe(resolve(HOME, "src"));
  });

  test("expands a home-shaped Glob pattern with no path argument", () => {
    const args = expandPathArgs(
      "Glob",
      { pattern: "~/notes/**" },
      CWD,
      OPTIONS,
    );
    expect(resolve(String(args.pattern))).toBe(
      resolve(join(HOME, "notes"), "**"),
    );
  });

  test("leaves an unresolved variable as written", () => {
    const args = expandPathArgs("LS", { path: "$NOT_SET/src" }, CWD, OPTIONS);
    expect(args.path).toBe(resolve(CWD, "$NOT_SET/src"));
  });

  test("does not treat a Grep regular expression as a path", () => {
    // A mid-value $NAME in a regular expression is an anchor plus literal
    // text, not a variable; expanding it would corrupt the search.
    const args = expandPathArgs("Grep", { pattern: "END$" }, CWD, OPTIONS);
    expect(args.pattern).toBe("END$");
  });

  test("does not expand a mid-pattern variable on Grep", () => {
    const args = expandPathArgs("Grep", { pattern: "foo|$HOME" }, CWD, OPTIONS);
    expect(args.pattern).toBe("foo|$HOME");
  });

  test("keeps a plain relative path unchanged (same object)", () => {
    const input = { path: "src/index.ts" };
    const args = expandPathArgs("LS", input, CWD, OPTIONS);
    expect(args).toBe(input);
  });

  test("does not touch tools that read no path", () => {
    const input = { path: "~/x", cmd: "ls ~/x" };
    const args = expandPathArgs("Bash", input, CWD, OPTIONS);
    expect(args).toBe(input);
    expect(args.path).toBe("~/x");
  });

  test("expands tool aliases through their canonical name", () => {
    const args = expandPathArgs(
      "read_file",
      { file_path: "~/a.txt" },
      CWD,
      OPTIONS,
    );
    expect(args.file_path).toBe(join(HOME, "a.txt"));
  });

  test("keeps a Windows drive path unchanged on a non-Windows host", () => {
    const input = { path: "C:\\\\Users\\\\test\\\\a.txt" };
    const args = expandPathArgs("LS", input, CWD, OPTIONS);
    expect(args).toBe(input);
  });

  test("keeps unrelated argument keys intact", () => {
    const args = expandPathArgs(
      "Glob",
      { pattern: "**/*.ts", path: "~/src", ignore: ["node_modules"] },
      CWD,
      OPTIONS,
    );
    expect(args.pattern).toBe("**/*.ts");
    expect(args.path).toBe(join(HOME, "src"));
    expect(args.ignore).toEqual(["node_modules"]);
  });
});

describe("redactPathSecrets", () => {
  const SECRET = "ghp_abcdefghijklmnop";

  test("masks a credential-looking environment value", () => {
    expect(redactPathSecrets(`token ${SECRET}`, { GITHUB_TOKEN: SECRET })).toBe(
      "token <redacted>",
    );
  });

  test("masks every occurrence", () => {
    expect(
      redactPathSecrets(`a ${SECRET} b ${SECRET}`, { GITHUB_TOKEN: SECRET }),
    ).toBe("a <redacted> b <redacted>");
  });

  test("leaves ordinary path values readable", () => {
    expect(redactPathSecrets("/home/me/src", { HOME: "/home/me" })).toBe(
      "/home/me/src",
    );
  });

  test("leaves short values alone so the trace stays legible", () => {
    expect(redactPathSecrets("value abc", { API_KEY: "abc" })).toBe(
      "value abc",
    );
  });

  test("leaves text without secrets untouched", () => {
    expect(redactPathSecrets("Read(src/index.ts)", {})).toBe(
      "Read(src/index.ts)",
    );
  });
});

// ============================================================================
// Checker wiring (moved here from permissions-checker.test.ts to stay under
// the 1,000-line ceiling: these four cases ARE this module's wiring contract)
// ============================================================================

// Platform-native fixtures: the checker resolves against the real path module,
// so a hard-coded "/Users/..." working directory is not a Windows path.
const A02_WORK = resolve("fixture", "a02-project");
const A02_OUTSIDE = resolve("fixture", "a02-shared");

/** Render a path as a permission-rule absolute pattern (Claude-style). */
function ruleAbsolutePath(target: string): string {
  const normalized = target.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[a-zA-Z]:\//.test(normalized) || normalized.startsWith("//")) {
    return normalized;
  }
  return `//${normalized.replace(/^\/+/, "")}`;
}

/** Run `body` with `name` temporarily set to `value` in the environment. */
function withEnv(name: string, value: string, body: () => void): void {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    body();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

describe("checker wiring", () => {
  // The checker reads process-wide singletons. "standard" is what the decision
  // table below assumes; without it a leftover mode from another file decides
  // the result.
  beforeEach(() => {
    permissionMode.setMode("standard");
  });

  afterEach(() => {
    permissionMode.reset();
    sessionPermissions.clear();
  });

  test("ViewImage on an expanded path outside the working directory must ask", () => {
    withEnv("HARUYUKI_A02_PERM_DIR", A02_OUTSIDE, () => {
      const result = checkPermission(
        "ViewImage",
        { path: "$HARUYUKI_A02_PERM_DIR/photo.png" },
        { allow: [], deny: [], ask: [] },
        A02_WORK,
      );

      // Before A-02 the raw "$NAME/..." token was resolved as a relative
      // path under the working directory, so the read-only tools auto-allowed
      // a file they were about to open from somewhere else entirely.
      expect(result.decision).toBe("ask");
    });
  });

  test("ReadLSP on an expanded path outside the working directory must ask", () => {
    withEnv("HARUYUKI_A02_PERM_DIR", A02_OUTSIDE, () => {
      const result = checkPermission(
        "ReadLSP",
        { file_path: "$HARUYUKI_A02_PERM_DIR/file.ts" },
        { allow: [], deny: [], ask: [] },
        A02_WORK,
      );

      expect(result.decision).toBe("ask");
    });
  });

  test("an expanded in-project path still auto-allows", () => {
    withEnv("HARUYUKI_A02_PERM_DIR", A02_WORK, () => {
      const result = checkPermission(
        "Read",
        { file_path: "$HARUYUKI_A02_PERM_DIR/src/index.ts" },
        { allow: [], deny: [], ask: [] },
        A02_WORK,
      );

      expect(result.decision).toBe("allow");
      expect(result.reason).toBe("Within working directory");
    });
  });

  test("a deny rule matches the expanded path, not the raw token", () => {
    // The rule names the absolute file the call opens. It can only match
    // after expansion: the raw "$NAME/.env" is not that path.
    const rulePath = ruleAbsolutePath(join(A02_WORK, ".env"));
    withEnv("HARUYUKI_A02_PERM_DIR", A02_WORK, () => {
      const result = checkPermission(
        "Read",
        { file_path: "$HARUYUKI_A02_PERM_DIR/.env" },
        { allow: [], deny: [`Read(${rulePath})`], ask: [] },
        A02_WORK,
      );

      expect(result.decision).toBe("deny");
      expect(result.matchedRule).toBe(`Read(${rulePath})`);
    });
  });
});
