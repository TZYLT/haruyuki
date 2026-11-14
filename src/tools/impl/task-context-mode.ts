/**
 * Task's `context_mode`: validate the agent-facing enum and reduce it to the
 * modes a Task fork may use.
 *
 * `standalone` is a valid provenance mode but not a Task launch mode — every
 * Task deploys a subagent into a conversation, so a parentless one has no
 * meaning here yet. The mode only takes effect on a `fork: true` subagent;
 * other launches still validate it so a typo fails loudly, and the omitted
 * case spells out `inherited-history` so a backend default change cannot
 * silently make Task forks context-only.
 */
import type { ConversationContextMode } from "@/types/conversation-provenance";

export type TaskContextMode = Exclude<ConversationContextMode, "standalone">;

const TASK_CONTEXT_MODES = ["inherited-history", "inherited-context"];

export type TaskContextModeResolution =
  | { mode: TaskContextMode }
  | { error: string };

export function resolveTaskContextMode(
  value: unknown,
): TaskContextModeResolution {
  if (value === undefined || value === null) {
    return { mode: "inherited-history" };
  }
  if (value === "inherited-history" || value === "inherited-context") {
    return { mode: value };
  }
  if (value === "standalone") {
    return {
      error:
        'context_mode "standalone" is not available for Task; use "inherited-history" (default) or "inherited-context"',
    };
  }
  return {
    error: `context_mode must be one of ${TASK_CONTEXT_MODES.join(", ")}; got ${JSON.stringify(value)}`,
  };
}
