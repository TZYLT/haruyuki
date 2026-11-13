/**
 * P-04 permission rules on the wire (M1 · B-05b).
 *
 * Kept in its own module so the pinned `protocol_v2.ts` only grows by
 * `DeviceStatus.permission_rules?` and one `import type` — the shape lives here
 * (§7.1 family rule; B-08 does the wiring).
 *
 * `scope` is re-declared instead of reusing `PermissionScope` from
 * `@/permissions/types` on purpose: that type says where a rule is *written*
 * (three settings files), while the wire also reports the in-memory session
 * store, a fourth origin that is never persisted. Sharing the type would widen
 * the enforcement-side writer's accepted scopes with a value its writers cannot
 * accept.
 */
export interface PermissionRuleWire {
  /** The rule text as stored, e.g. `Bash(npm run lint)` or `Read(**)`. */
  rule: string;
  /** The bucket that governs the decision, matching `PermissionRules`. */
  type: "allow" | "deny" | "ask" | "alwaysAsk";
  /**
   * Where this rule lives:
   *
   * - `project` / `local` / `user`: a settings file — `.haruyuki/settings.json`,
   *   `.haruyuki/settings.local.json`, `~/.haruyuki/settings.json`;
   * - `session`: `sessionPermissions`, held in process memory only.
   *
   * **`session` is process-level, not conversation-level.** `sessionPermissions`
   * is a singleton, so a rule added while serving one conversation is visible to
   * every conversation this process serves (route R/B-05b). The wire says
   * `session` so a client renders it as "this session" rather than a per-agent
   * rule; the name is the honest one for a process-wide store.
   */
  scope: "project" | "local" | "user" | "session";
}
