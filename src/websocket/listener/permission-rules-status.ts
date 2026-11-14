/**
 * P-04 permission-rule projection for `device_status` (M1 B-05b).
 *
 * `loader.ts:loadPermissions` merges local → project → user, so a rule's source
 * file is lost; this module re-reads those files and reports the scope. Disk
 * rules are cached five seconds per cwd; session rules are read every call.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getUserSettingsPaths } from "@/permissions/loader";
import { sessionPermissions } from "@/permissions/session";
import type { PermissionRuleWire } from "@/types/permission-rules-protocol";
import { APP_SUBDIRS, projectAppHomePath } from "@/utils/app-paths";

/** Rule buckets, in `PermissionRules` order — also the wire order. */
const RULE_TYPES = ["allow", "deny", "ask", "alwaysAsk"] as const;
/** How long one cwd's disk rules are reused; see above. */
export const PERMISSION_RULES_TTL_MS = 5_000;
const PERMISSION_RULES_CACHE_LIMIT = 32;

type Scope = PermissionRuleWire["scope"];
type Cached = { expiresAt: number; rules: PermissionRuleWire[] };
const diskRulesByWorkingDirectory = new Map<string, Cached>();

/** A settings file's rules, in bucket order; empty when absent or unparsable. */
function fileRules(path: string, scope: Scope): PermissionRuleWire[] {
  let permissions: unknown;
  try {
    permissions = (
      JSON.parse(readFileSync(path, "utf-8")) as {
        permissions?: unknown;
      } | null
    )?.permissions;
  } catch {
    return [];
  }
  if (typeof permissions !== "object" || permissions === null) return [];
  const rules: PermissionRuleWire[] = [];
  for (const type of RULE_TYPES) {
    const list = (permissions as Record<string, unknown>)[type];
    if (!Array.isArray(list)) continue;
    for (const rule of list) {
      if (typeof rule === "string" && rule.trim()) {
        rules.push({ rule, type, scope });
      }
    }
  }
  return rules;
}

/**
 * Disk rules for one cwd, cached. A missing scope falls back to `project` (the
 * settings page's default write scope); user paths come from `getUserSettingsPaths`
 * — the loader's own resolver, `HARUYUKI_HOME` included — and both user files share
 * one scope, the legacy XDG path being read only for compatibility.
 */
function cachedDiskRuleWires(
  workingDirectory: string | null,
  now: number,
): PermissionRuleWire[] {
  // The harness root is part of the identity, not just the cwd: user-level
  // rules live under `HARUYUKI_HOME`, and a cache keyed by cwd alone would keep
  // serving the previous root's rules for the rest of the TTL when the root
  // moves (tests redirect it per case; a process normally fixes it at start).
  const user = getUserSettingsPaths();
  const key = [
    workingDirectory ? resolve(workingDirectory) : "-",
    user.canonical,
    user.legacy,
  ].join("\u0000");
  const hit = diskRulesByWorkingDirectory.get(key);
  if (hit && hit.expiresAt > now) return hit.rules;
  const sources: Array<[string, Scope]> = [
    [user.legacy, "user"],
    [user.canonical, "user"],
  ];
  if (workingDirectory) {
    const project = (file: string) =>
      projectAppHomePath(workingDirectory, file);
    sources.unshift(
      [project(APP_SUBDIRS.settingsFile), "project"],
      [project(APP_SUBDIRS.localSettingsFile), "local"],
    );
  }
  const rules = sources.flatMap(([path, scope]) =>
    fileRules(path, scope ?? "project"),
  );
  if (
    diskRulesByWorkingDirectory.size >= PERMISSION_RULES_CACHE_LIMIT &&
    !diskRulesByWorkingDirectory.has(key)
  ) {
    diskRulesByWorkingDirectory.clear();
  }
  diskRulesByWorkingDirectory.set(key, {
    expiresAt: now + PERMISSION_RULES_TTL_MS,
    rules,
  });
  return rules;
}

/**
 * `DeviceStatus.permission_rules`, or `undefined` when there is nothing to report
 * (the field is optional and additive, so an empty list stays off the wire).
 *
 * Session rules are read here, uncached, as `scope: "session"` — **process-level,
 * not conversation-level**: `sessionPermissions` is a singleton, so a rule added
 * while serving one conversation is visible to every conversation this process
 * serves (route R/B-05b's accepted trade-off). `now` is injectable for TTL tests.
 */
export function buildPermissionRulesProjection(
  workingDirectory: string | null,
  now: number = Date.now(),
): PermissionRuleWire[] | undefined {
  // Copy: the cache owns its array; mutating it would leak session rules.
  const rules = [...cachedDiskRuleWires(workingDirectory, now)];
  const session = sessionPermissions.getRules();
  for (const type of RULE_TYPES) {
    for (const rule of session[type] ?? []) {
      rules.push({ rule, type, scope: "session" });
    }
  }
  return rules.length > 0 ? rules : undefined;
}

/** Drop every cached disk projection; used by tests after editing a file. */
export function resetPermissionRulesProjectionCache(): void {
  diskRulesByWorkingDirectory.clear();
}
