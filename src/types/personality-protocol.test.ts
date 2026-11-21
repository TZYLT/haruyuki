/**
 * Contract coverage for P-13 `agent_personality_apply` (W4).
 *
 * The handler tests in `websocket/listener/commands/personality.test.ts` own the
 * behaviour; this file pins the *wire contract* of the family, in the same shape
 * as `embedding-protocol.test.ts`:
 *
 * - the response carries all three booleans on every path, so a client never
 *   branches on `success` to read `changed` / `applied` / `requires_recompile`;
 * - `reason` is a closed five-value vocabulary (D-5) and the type cannot drift
 *   from {@link AGENT_PERSONALITY_APPLY_REASONS} without failing here;
 * - the accepted preset set is exactly the `create_agent` set, sourced from
 *   `personality-presets` rather than re-spelled in the protocol module.
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_CREATE_AGENT_PERSONALITIES } from "@/agent/personality-presets";
import type {
  AgentPersonalityApplyCommand,
  AgentPersonalityApplyReason,
  AgentPersonalityApplyResponseMessage,
  AgentPersonalityPresetId,
} from "@/types/personality-protocol";
import { AGENT_PERSONALITY_APPLY_REASONS } from "@/types/personality-protocol";

const COMMAND: AgentPersonalityApplyCommand = {
  type: "agent_personality_apply",
  request_id: "req-1",
  agent_id: "agent-1",
  personality: "linus",
};

const SUCCESS: AgentPersonalityApplyResponseMessage = {
  type: "agent_personality_apply_response",
  request_id: "req-1",
  success: true,
  changed: true,
  applied: false,
  requires_recompile: true,
};

const FAILURE: AgentPersonalityApplyResponseMessage = {
  type: "agent_personality_apply_response",
  request_id: "req-1",
  success: false,
  changed: false,
  applied: false,
  requires_recompile: false,
  reason: "dirty_worktree",
  error: "Memory repo has uncommitted changes.",
};

describe("agent_personality_apply wire contract", () => {
  test("the command is scoped by agent_id, not by runtime", () => {
    // Deliberate difference from the `embedding_*` family: this command acts on
    // a named agent, which need not be the runtime's own. A `runtime` field
    // creeping in would reintroduce the ambiguity this shape avoids.
    expect("agent_id" in COMMAND).toBe(true);
    expect("runtime" in COMMAND).toBe(false);
    expect(COMMAND.personality).toBe("linus");
  });

  test("success carries changed, applied and requires_recompile", () => {
    // A local-memfs rewrite: the commit exists (changed) but the frozen prefix
    // is not compiled yet (not applied, recompile required) — the normal case.
    expect(SUCCESS.success).toBe(true);
    expect(SUCCESS.changed).toBe(true);
    expect(SUCCESS.applied).toBe(false);
    expect(SUCCESS.requires_recompile).toBe(true);
    expect(SUCCESS.reason).toBeUndefined();
  });

  test("failure still carries all three booleans", () => {
    // Absent booleans would force `success && x` reads at every call site.
    expect(FAILURE.success).toBe(false);
    expect(FAILURE.changed).toBe(false);
    expect(FAILURE.applied).toBe(false);
    expect(FAILURE.requires_recompile).toBe(false);
  });

  test("reason is exactly the five D-5 values", () => {
    expect([...AGENT_PERSONALITY_APPLY_REASONS]).toEqual([
      "memfs_disabled",
      "dirty_worktree",
      "busy",
      "unknown_personality",
      "apply_failed",
    ]);
  });

  test("each vocabulary value is assignable as reason", () => {
    // Compile-time proof that the exported tuple and the union agree: adding a
    // value to one and not the other fails `tsc` here.
    for (const reason of AGENT_PERSONALITY_APPLY_REASONS) {
      const response: AgentPersonalityApplyResponseMessage = {
        ...FAILURE,
        reason: reason satisfies AgentPersonalityApplyReason,
      };
      expect(response.reason).toBe(reason);
    }
  });

  test("the accepted preset set is the create_agent set", () => {
    const presets: AgentPersonalityPresetId[] = [
      ...DEFAULT_CREATE_AGENT_PERSONALITIES,
    ];
    expect(presets).toEqual(["memo", "tutorial", "blank", "linus", "kawaii"]);
    // The `PersonalityId`-wider presets are intentionally not accepted; the
    // handler reports them as `unknown_personality` rather than dropping them.
    for (const wider of ["coding", "claude", "codex"]) {
      expect(presets).not.toContain(wider);
    }
  });
});
