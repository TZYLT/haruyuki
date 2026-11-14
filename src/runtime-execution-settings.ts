import { SUBAGENT_DEPTH_ENV } from "@/tools/subagent-tool-policy";

/** CLI execution options owned by one listener conversation, never process.env. */
export interface RuntimeExecutionSettings {
  tools?: string[];
  preload_skills?: string[];
  allowed_tools: string[];
  disallowed_tools: string[];
  max_turns?: number;
  parent_agent_id?: string;
  /** Agent whose MCP placement this turn reads; see `@/mcp-scope`. */
  mcp_agent_id?: string;
  /**
   * Nesting depth this turn runs at (0 = root). The primary transport is the
   * child process env; this field exists so a listener-owned turn can carry
   * the depth explicitly, next to `parent_agent_id`. See
   * `@/tools/subagent-tool-policy`.
   */
  subagent_depth?: number;
  agent_role?: "subagent";
  transcript_path?: string;
  memory_directory?: string;
  /**
   * Cross-agent message depth for this turn (U-22). Turn setup may set it to 1
   * when the turn was produced by a queued agent message; `SendAgentMessage`
   * reads it to refuse forwarding (`hop > 1`) and to stamp the next hop. Absent
   * is a direct turn — the ordinary case.
   */
  agent_message_hop?: number;
  disable_memory_guard: boolean;
}

export function isRuntimeExecutionSettings(
  value: unknown,
): value is RuntimeExecutionSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const settings = value as Record<string, unknown>;
  const strings = (items: unknown): items is string[] =>
    Array.isArray(items) && items.every((item) => typeof item === "string");
  return (
    strings(settings.allowed_tools) &&
    strings(settings.disallowed_tools) &&
    (settings.tools === undefined || strings(settings.tools)) &&
    (settings.preload_skills === undefined ||
      strings(settings.preload_skills)) &&
    typeof settings.disable_memory_guard === "boolean" &&
    (settings.max_turns === undefined ||
      (typeof settings.max_turns === "number" &&
        Number.isSafeInteger(settings.max_turns) &&
        settings.max_turns > 0)) &&
    (settings.agent_role === undefined || settings.agent_role === "subagent") &&
    (settings.agent_message_hop === undefined ||
      (typeof settings.agent_message_hop === "number" &&
        Number.isSafeInteger(settings.agent_message_hop) &&
        settings.agent_message_hop >= 0)) &&
    (settings.subagent_depth === undefined ||
      (typeof settings.subagent_depth === "number" &&
        Number.isSafeInteger(settings.subagent_depth) &&
        settings.subagent_depth >= 0)) &&
    [
      "parent_agent_id",
      "mcp_agent_id",
      "transcript_path",
      "memory_directory",
    ].every(
      (key) => settings[key] === undefined || typeof settings[key] === "string",
    )
  );
}

export function getRuntimeExecutionEnv(
  env: NodeJS.ProcessEnv,
  settings?: RuntimeExecutionSettings,
): NodeJS.ProcessEnv {
  if (!settings) return env;
  const scoped = { ...env };
  // Absence is meaningful: a child must not inherit another turn's identity.
  delete scoped.HARUYUKI_PARENT_AGENT_ID;
  delete scoped.HARUYUKI_MCP_AGENT_ID;
  delete scoped.HARUYUKI_CODE_AGENT_ROLE;
  // Not inherited: a child process is a fresh agent and may send its own
  // messages, so only this turn's own forwarded depth may mark it.
  delete scoped.HARUYUKI_AGENT_MESSAGE_HOP;
  delete scoped.TRANSCRIPT_PATH;
  delete scoped.MEMORY_DIR;
  delete scoped.LETTA_MEMORY_DIR;
  if (settings.parent_agent_id)
    scoped.HARUYUKI_PARENT_AGENT_ID = settings.parent_agent_id;
  if (settings.mcp_agent_id)
    scoped.HARUYUKI_MCP_AGENT_ID = settings.mcp_agent_id;
  // Depth is deliberately *not* cleared when the settings omit it: an
  // in-process nesting chain (manager -> child env) inherits the current
  // process's depth, and blanking it would reset a grandchild to depth 1.
  if (settings.subagent_depth !== undefined)
    scoped[SUBAGENT_DEPTH_ENV] = String(settings.subagent_depth);
  if (settings.agent_role)
    scoped.HARUYUKI_CODE_AGENT_ROLE = settings.agent_role;
  if (settings.agent_message_hop !== undefined) {
    scoped.HARUYUKI_AGENT_MESSAGE_HOP = String(settings.agent_message_hop);
  }
  if (settings.transcript_path)
    scoped.TRANSCRIPT_PATH = settings.transcript_path;
  if (settings.memory_directory !== undefined) {
    scoped.MEMORY_DIR = settings.memory_directory;
    scoped.LETTA_MEMORY_DIR = settings.memory_directory;
  }
  return scoped;
}
