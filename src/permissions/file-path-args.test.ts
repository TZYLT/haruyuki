import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ModPermissionDefinition } from "@/mods/permission-registry";
import {
  checkPermission,
  checkPermissionWithHooks,
} from "@/permissions/checker";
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
  env: { HOME, WORKSPACE: HOME } as NodeJS.ProcessEnv,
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

  test("never expands a Grep pattern, unlike a Glob pattern", () => {
    // Grep's `pattern` is a regular expression that ripgrep receives verbatim
    // (`grep.ts` expands only `path`), so expanding it would only hand the
    // cross-agent guard a path the tool never opens.
    expect(
      expandPathArgs("Grep", { pattern: "$HOME/x" }, CWD, OPTIONS).pattern,
    ).toBe("$HOME/x");
    expect(
      expandPathArgs("Grep", { pattern: "~/x" }, CWD, OPTIONS).pattern,
    ).toBe("~/x");
    // Glob's `pattern` is a path prefix, so the same value must expand.
    expect(
      resolve(
        String(
          expandPathArgs("Glob", { pattern: "$HOME/x" }, CWD, OPTIONS).pattern,
        ),
      ),
    ).toBe(resolve(HOME, "x"));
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

  test("masks a longer value before a shorter one that prefixes it", () => {
    // Replacing `abcdef` first would leave the `gh` suffix of the real secret
    // behind; the trace must not leak a tail of the value it is masking.
    expect(
      redactPathSecrets("token abcdefgh", {
        API_KEY: "abcdef",
        SECRET_KEY: "abcdefgh",
      }),
    ).toBe("token <redacted>");
  });

  test("masks a Windows-shaped value inside the serialised trace", () => {
    // The trace is JSON, so a backslash-bearing value appears escaped. Matching
    // only the raw spelling would print the whole path unmasked on Windows.
    const secret = "C:\\secrets\\token";
    const payload = JSON.stringify({ query: `Read(${secret}/x)` });

    expect(payload).toContain("C:\\\\secrets");
    expect(redactPathSecrets(payload, { AUTH_TOKEN: secret })).toBe(
      JSON.stringify({ query: "Read(<redacted>/x)" }),
    );
  });

  test("does not let a value rewrite the marker it produced", () => {
    expect(
      redactPathSecrets("x realsecret y", {
        AUTH_SECRET: "realsecret",
        API_KEY: "redacted",
      }),
    ).toBe("x <redacted> y");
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

  test("the stderr trace masks the expanded credential", () => {
    // End-to-end for the A-02 trace requirement: expansion substitutes the
    // value into the query, and the value is a Windows-shaped path on win32
    // (JSON doubles its backslashes), so both spellings must be masked.
    const secret = resolve("fixture", "a02-trace-token");
    const serialisedSecret = JSON.stringify(secret).slice(1, -1);
    const originalTrace = process.env.HARUYUKI_PERMISSION_TRACE;
    const originalTraceAll = process.env.HARUYUKI_PERMISSION_TRACE_ALL;
    process.env.HARUYUKI_PERMISSION_TRACE = "1";
    process.env.HARUYUKI_PERMISSION_TRACE_ALL = "1";
    const lines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      withEnv("HARUYUKI_A02_TRACE_TOKEN", secret, () => {
        checkPermission(
          "Read",
          { file_path: "$HARUYUKI_A02_TRACE_TOKEN/x.md" },
          { allow: [], deny: [], ask: [] },
          A02_WORK,
        );
      });
    } finally {
      console.error = originalError;
      if (originalTrace === undefined)
        delete process.env.HARUYUKI_PERMISSION_TRACE;
      else process.env.HARUYUKI_PERMISSION_TRACE = originalTrace;
      if (originalTraceAll === undefined) {
        delete process.env.HARUYUKI_PERMISSION_TRACE_ALL;
      } else {
        process.env.HARUYUKI_PERMISSION_TRACE_ALL = originalTraceAll;
      }
    }

    const trace = lines.find((line) => line.includes("[permissions] trace"));
    expect(trace).toBeDefined();
    expect(trace).not.toContain(secret);
    expect(trace).not.toContain(serialisedSecret);
    expect(trace).toContain("<redacted>");
  });

  test("a Grep pattern is not turned into a path for the cross-agent guard", () => {
    // End-to-end for A-02's Grep carve-out. The checker hands the guard the
    // expanded args, so a pattern that expands to another agent's memory would
    // deny the call. A custom variable is used because the guard expands `~`
    // and `$HOME` itself; the tool never opens a Grep pattern, so it must not
    // be denied for one.
    const foreignMemory = join(
      homedir(),
      ".haruyuki",
      "agents",
      "agent-other",
      "memory",
      "x",
    );
    withEnv("HARUYUKI_A02_GREP_PATTERN", foreignMemory, () => {
      const result = checkPermission(
        "Grep",
        { pattern: "$HARUYUKI_A02_GREP_PATTERN" },
        { allow: [], deny: [], ask: [] },
        A02_WORK,
      );

      expect(result.decision).toBe("allow");
      expect(result.matchedRule).toBeUndefined();
    });
  });

  test("mod permission checks receive the expanded path", async () => {
    // A-02/D20: the mod callback used to read the model's raw argument, so a
    // path-based mod rule judged `~/photo.png` as a relative path under the
    // working directory. It must see the same value the decision used.
    const seen: Array<Record<string, unknown>> = [];
    const probe: ModPermissionDefinition = {
      id: "path-probe",
      description: "records the arguments it is asked about",
      path: "/tmp/path-probe.ts",
      activationSignal: new AbortController().signal,
      check: (event) => {
        seen.push(event.args);
        return undefined;
      },
    };

    const result = await checkPermissionWithHooks(
      "ViewImage",
      { path: "~/photo.png" },
      { allow: [], deny: [], ask: [] },
      A02_WORK,
      undefined,
      undefined,
      new Map([["path-probe", probe]]),
    );

    expect(result.decision).toBe("ask");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe(join(homedir(), "photo.png"));
    expect(seen[0]?.path).not.toBe("~/photo.png");
  });
});
