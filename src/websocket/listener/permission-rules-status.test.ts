import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getUserSettingsPaths } from "@/permissions/loader";
import { sessionPermissions } from "@/permissions/session";
import { settingsManager } from "@/settings-manager";
import type { PermissionRuleWire } from "@/types/permission-rules-protocol";
import { APP_SUBDIRS, projectAppHomePath } from "@/utils/app-paths";
import {
  buildPermissionRulesProjection,
  PERMISSION_RULES_TTL_MS,
  resetPermissionRulesProjectionCache,
} from "./permission-rules-status";

/**
 * P-04 scope projection: which settings file each rule came from.
 *
 * `HARUYUKI_HOME` is redirected per test so the user-level file is a temp file,
 * not the operator's settings. `settingsManager` is a process-wide singleton
 * (AGENTS.md), so it is reset and re-initialised against the same temp home.
 * `sessionPermissions` is a singleton too: it is cleared in both hooks, which is
 * what the isolation cases below also assert.
 */

let tempRoot: string;
let workingDirectory: string;
let previousHaruyukiHome: string | undefined;

function writeSettings(
  path: string,
  permissions: Record<string, string[]>,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ permissions }));
}

function projectSettingsPath(): string {
  return projectAppHomePath(workingDirectory, APP_SUBDIRS.settingsFile);
}

function localSettingsPath(): string {
  return projectAppHomePath(workingDirectory, APP_SUBDIRS.localSettingsFile);
}

function userSettingsPath(): string {
  return getUserSettingsPaths().canonical;
}

function scopesFor(
  rules: PermissionRuleWire[] | undefined,
  rule: string,
): (PermissionRuleWire["scope"] | undefined)[] {
  return (rules ?? [])
    .filter((entry) => entry.rule === rule)
    .map((entry) => entry.scope);
}

beforeEach(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), "perm-rules-"));
  workingDirectory = join(tempRoot, "project");
  mkdirSync(workingDirectory, { recursive: true });
  previousHaruyukiHome = process.env.HARUYUKI_HOME;
  process.env.HARUYUKI_HOME = join(tempRoot, "home");
  mkdirSync(process.env.HARUYUKI_HOME, { recursive: true });
  sessionPermissions.clear();
  resetPermissionRulesProjectionCache();
  // The settings manager is a process singleton: reset before re-initialising so
  // this test reads the temp home and leaves nothing behind for the next one.
  await settingsManager.reset();
  await settingsManager.initialize();
});

afterEach(async () => {
  await settingsManager.reset();
  sessionPermissions.clear();
  resetPermissionRulesProjectionCache();
  if (previousHaruyukiHome === undefined) {
    delete process.env.HARUYUKI_HOME;
  } else {
    process.env.HARUYUKI_HOME = previousHaruyukiHome;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("buildPermissionRulesProjection", () => {
  test("a session rule appears with scope session on the next projection", () => {
    sessionPermissions.addRule("Read(**)", "allow");

    const rules = buildPermissionRulesProjection(workingDirectory);

    expect(rules).toEqual([
      { rule: "Read(**)", type: "allow", scope: "session" },
    ]);
  });

  test("session rules are not cached: a rule added after a read is visible at once", () => {
    expect(buildPermissionRulesProjection(workingDirectory)).toBeUndefined();

    sessionPermissions.addRule("Bash(ls:*)", "alwaysAsk");
    const rules = buildPermissionRulesProjection(workingDirectory);

    expect(scopesFor(rules, "Bash(ls:*)")).toEqual(["session"]);
    // The bucket is carried through, not flattened to allow.
    expect(rules?.[0]).toMatchObject({ type: "alwaysAsk" });
  });

  test("each of the three files contributes its own scope", () => {
    writeSettings(projectSettingsPath(), { allow: ["Bash(npm run lint)"] });
    writeSettings(localSettingsPath(), { deny: ["Read(.env)"] });
    writeSettings(userSettingsPath(), { ask: ["Bash(git push:*)"] });

    const rules = buildPermissionRulesProjection(workingDirectory);

    expect(scopesFor(rules, "Bash(npm run lint)")).toEqual(["project"]);
    expect(scopesFor(rules, "Read(.env)")).toEqual(["local"]);
    expect(scopesFor(rules, "Bash(git push:*)")).toEqual(["user"]);
    expect(rules).toHaveLength(3);
  });

  test("the same rule in two files keeps both scopes", () => {
    writeSettings(projectSettingsPath(), { allow: ["Read(**)"] });
    writeSettings(localSettingsPath(), { allow: ["Read(**)"] });

    expect(
      scopesFor(buildPermissionRulesProjection(workingDirectory), "Read(**)"),
    ).toEqual(["project", "local"]);
  });

  test("no rules at all yields undefined rather than an empty list", () => {
    expect(buildPermissionRulesProjection(workingDirectory)).toBeUndefined();
    // The user file does not exist either; the absence is not fabricated.
    expect(buildPermissionRulesProjection(null)).toBeUndefined();
  });

  test("a working directory of null still reports the user-level file", () => {
    writeSettings(userSettingsPath(), { allow: ["Read(**)"] });

    const rules = buildPermissionRulesProjection(null);

    expect(rules).toEqual([{ rule: "Read(**)", type: "allow", scope: "user" }]);
  });

  test("clearing the session store removes only the session rules", () => {
    writeSettings(projectSettingsPath(), { allow: ["Bash(npm run lint)"] });
    sessionPermissions.addRule("Read(**)", "allow");
    expect(buildPermissionRulesProjection(workingDirectory)).toHaveLength(2);

    sessionPermissions.clear();
    const rules = buildPermissionRulesProjection(workingDirectory);

    expect(scopesFor(rules, "Bash(npm run lint)")).toEqual(["project"]);
    expect(scopesFor(rules, "Read(**)")).toEqual([]);
  });

  test("disk rules are reused until the TTL expires", () => {
    const settingsPath = projectSettingsPath();
    writeSettings(settingsPath, { allow: ["Bash(before)"] });
    const start = 1_000;

    const first = buildPermissionRulesProjection(workingDirectory, start);
    expect(scopesFor(first, "Bash(before)")).toEqual(["project"]);

    // Written inside the window: the cached projection still answers.
    writeSettings(settingsPath, { allow: ["Bash(after)"] });
    const cached = buildPermissionRulesProjection(
      workingDirectory,
      start + PERMISSION_RULES_TTL_MS - 1,
    );
    expect(scopesFor(cached, "Bash(before)")).toEqual(["project"]);
    expect(scopesFor(cached, "Bash(after)")).toEqual([]);

    // Past the window: the read happens again.
    const fresh = buildPermissionRulesProjection(
      workingDirectory,
      start + PERMISSION_RULES_TTL_MS,
    );
    expect(scopesFor(fresh, "Bash(after)")).toEqual(["project"]);
    expect(scopesFor(fresh, "Bash(before)")).toEqual([]);
  });

  test("the cache is keyed by the harness root, not only the working directory", () => {
    writeSettings(userSettingsPath(), { allow: ["Read(home-one)"] });
    const start = 5_000;
    expect(
      scopesFor(
        buildPermissionRulesProjection(workingDirectory, start),
        "Read(home-one)",
      ),
    ).toEqual(["user"]);

    process.env.HARUYUKI_HOME = join(tempRoot, "home-two");
    writeSettings(userSettingsPath(), { allow: ["Read(home-two)"] });

    const second = buildPermissionRulesProjection(
      workingDirectory,
      start + PERMISSION_RULES_TTL_MS - 1,
    );
    // Same cwd inside the TTL, but a different harness root: the cached entry
    // belongs to the old root and must not answer for the new one.
    expect(scopesFor(second, "Read(home-two)")).toEqual(["user"]);
    expect(scopesFor(second, "Read(home-one)")).toEqual([]);
  });

  test("unparsable and shapeless settings files are skipped, not thrown", () => {
    mkdirSync(dirname(projectSettingsPath()), { recursive: true });
    writeFileSync(projectSettingsPath(), "{ not json");
    writeSettings(localSettingsPath(), { allow: ["Read(**)"] });
    writeFileSync(
      join(tempRoot, "home", "settings.json"),
      '{"permissions": 7}',
    );

    const rules = buildPermissionRulesProjection(workingDirectory);

    expect(rules).toEqual([
      { rule: "Read(**)", type: "allow", scope: "local" },
    ]);
  });

  test("every bucket is reported, in PermissionRules order", () => {
    writeSettings(projectSettingsPath(), {
      allow: ["a"],
      deny: ["b"],
      ask: ["c"],
      alwaysAsk: ["d"],
    });

    expect(
      buildPermissionRulesProjection(workingDirectory)?.map((r) => r.type),
    ).toEqual(["allow", "deny", "ask", "alwaysAsk"]);
  });
});
