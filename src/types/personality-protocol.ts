/**
 * P-13 `agent_personality_apply` — switch an agent's memory repo to a built-in
 * personality preset over the app-server protocol (0.7.0 batch 2, W4).
 *
 * Kept in its own module so the pinned `protocol_v2.ts` only grows by the union
 * entries (the family rule in `AGENTS.md` §App-Server Protocol; W5 wires it).
 *
 * Ground truth, so the shape is not guessed at again:
 *
 * - `system` **is** an agent field (`AgentUpdateParams.system?: string | null`),
 *   already writable through `agent_update`. Nothing here duplicates it.
 * - `personality` is **not** a field, and there is no `agent.createPreset`
 *   command in this repo (that name was invented by the proposal). The real
 *   entry point is `applyPersonalityToMemory` in `@/agent/personality`, which
 *   **rewrites the memory repo**: it edits the persona/human files and commits
 *   them. That is the operation this command exposes, and its "write then
 *   recompile" behaviour is why {@link
 *   AgentPersonalityApplyResponseMessage.requires_recompile} is `true` on the
 *   normal local-memfs path.
 */

import type { DefaultCreateAgentPersonalityId } from "@/agent/personality-presets";

/**
 * The five presets this command accepts.
 *
 * Reused from `@/agent/personality-presets` (`DEFAULT_CREATE_AGENT_PERSONALITIES`,
 * the tuple `create_agent.personality` already uses in `protocol_v2.ts`) rather
 * than re-spelling the list: a preset added there must not silently become
 * unappliable here, and two hand-copied lists drift (§2.4 P-13).
 *
 * Note it is the *narrower* set: `PersonalityId` also carries `coding`, `claude`
 * and `codex`, which `create_agent` does not offer either.
 */
export type AgentPersonalityPresetId = DefaultCreateAgentPersonalityId;

/**
 * Why an apply did not take effect (D-5 — the machine-readable vocabulary).
 *
 * Exactly five values, and nothing else may ever be used as a `reason`: a
 * client branches on these strings, so the raw exception text goes into `error`
 * instead of being smuggled through this field.
 *
 * - `memfs_disabled` — memory filesystem is off for that agent, so there is no
 *   memory repo to rewrite. The GUI should point at `/memory memfs enable`.
 * - `dirty_worktree` — the memory repo has uncommitted changes.
 *   `applyPersonalityToMemory` refuses that state to avoid mixing a personality
 *   commit with someone else's uncommitted work.
 * - `busy` — another switch is still in flight in this process. Not queued on
 *   purpose (D-4): a queued request looks to a desktop like no answer at all.
 * - `unknown_personality` — the `personality` value is not one of {@link
 *   AgentPersonalityPresetId}.
 * - `apply_failed` — anything else the rewrite threw, or a failing precondition
 *   probe.
 */
export const AGENT_PERSONALITY_APPLY_REASONS = [
  "memfs_disabled",
  "dirty_worktree",
  "busy",
  "unknown_personality",
  "apply_failed",
] as const;

export type AgentPersonalityApplyReason =
  (typeof AGENT_PERSONALITY_APPLY_REASONS)[number];

/**
 * `agent_personality_apply`: rewrite one agent's memory repo to a preset.
 *
 * **Scoped by `agent_id`, not by `runtime`.** This is deliberate and differs
 * from the `embedding_*` family, whose commands carry
 * `runtime: AgentRuntimeScope` because they read or write the *current*
 * runtime's own data. A personality switch is an operation *performed on a
 * named agent* — a desktop may manage several agents at once and switch one
 * that is not the runtime it is currently talking to — so a runtime scope would
 * force the client to lie about which agent it means.
 */
export interface AgentPersonalityApplyCommand {
  type: "agent_personality_apply";
  request_id: string;
  /** The agent whose memory repo is rewritten. Required and non-empty. */
  agent_id: string;
  /**
   * One of {@link AgentPersonalityPresetId}: `memo`, `tutorial`, `blank`,
   * `linus`, `kawaii`.
   *
   * Declared as `string` rather than the union **on purpose**: inbound parsing
   * drops a frame whose guard rejects it, which would turn an invalid preset
   * into a silent timeout instead of a machine-readable
   * `unknown_personality`. The preset check therefore lives in the handler
   * (`isAgentPersonalityPresetId` + the reason vocabulary), and this type is
   * the *trusted-input* shape, not the client's. A client-side typing helper
   * should use {@link AgentPersonalityPresetId}.
   */
  personality: string;
}

export interface AgentPersonalityApplyResponseMessage {
  type: "agent_personality_apply_response";
  request_id: string;
  /**
   * Whether the command was answered without error. Deliberately **not** the
   * same as `applied`: a local-memfs rewrite succeeds as a request and still
   * needs a recompile before the new persona reaches a conversation.
   */
  success: boolean;
  /** The memory repo actually changed (a commit was written or was a no-op). */
  changed: boolean;
  /** The preset is in effect for the next turn, without a recompile. */
  applied: boolean;
  /**
   * A recompile is needed before the change reaches the frozen prefix. `true`
   * whenever `changed` is `true`: the local-memfs branch only registers the
   * commit, and every branch applies at an application point, never from the
   * protocol handler. A no-op switch reports `false` because the requested
   * preset is already in effect.
   */
  requires_recompile: boolean;
  /** Present only on failure; always one of {@link AgentPersonalityApplyReason}. */
  reason?: AgentPersonalityApplyReason;
  /**
   * Human-readable detail (the original exception text, or around a rejected
   * preset / disabled memfs). Never branched on by a client — `reason` is.
   */
  error?: string;
}
