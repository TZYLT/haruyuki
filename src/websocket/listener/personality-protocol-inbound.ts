import type { AgentPersonalityApplyCommand } from "@/types/personality-protocol";
import { isObjectRecord } from "./protocol-validation";

/**
 * Runtime guard for `agent_personality_apply` (W4).
 *
 * Same shape as `usage-protocol-inbound.ts` / `context-pending-protocol-inbound.ts`:
 * accept `unknown`, check the discriminant and every field the handler relies
 * on, and narrow — no `as` assertion, because a guard that trusts its input is
 * not a guard. `protocol-inbound.ts` (pinned) adds this to the
 * `parseServerMessage` OR-chain; W5 does that wiring.
 *
 * **`personality` is checked as a non-empty string only, not against the
 * preset list.** That is deliberate: a frame this guard rejects is dropped by
 * `parseServerMessage` before any handler sees it, so validating the preset here
 * would turn an unknown preset into a silent timeout. A wrong preset (a typo, or
 * one of the wider `PersonalityId` values such as `coding` that `create_agent`
 * does not offer either) must instead reach the handler and come back as
 * `reason: "unknown_personality"` — the machine-readable answer clients need.
 * The envelope (shape, discriminant, ids) is still refused here.
 */
export function isAgentPersonalityApplyCommand(
  value: unknown,
): value is AgentPersonalityApplyCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "agent_personality_apply" &&
    isNonEmptyString(value.request_id) &&
    // Required, not optional: the memory repo belongs to exactly one agent, and
    // letting the listener pick a default would rewrite the wrong repository.
    isNonEmptyString(value.agent_id) &&
    isNonEmptyString(value.personality)
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
