import { getRuntimeContext } from "@/runtime-context";
import { getRuntimeExecutionEnv } from "@/runtime-execution-settings";

/**
 * Resolve which agent owns the MCP resources this process may use.
 *
 * A freshly created subagent is a new agent with no MCP servers of its own, so
 * the launcher stamps `HARUYUKI_MCP_AGENT_ID` with the spawning agent's id and
 * the child reads that agent's MCP placement. This is deliberately separate
 * from `HARUYUKI_AGENT_ID`: conversation identity stays the worker's own.
 *
 * The env is resolved per turn from the runtime execution settings so a stale
 * ambient value cannot leak across turns; an unset or blank scope means "use
 * this process's own agent id".
 */
export function getMcpScopeAgentId(
  agentId: string,
  env?: NodeJS.ProcessEnv,
): string;
export function getMcpScopeAgentId(
  agentId: string | undefined,
  env?: NodeJS.ProcessEnv,
): string | undefined;
export function getMcpScopeAgentId(
  agentId: string | undefined,
  env: NodeJS.ProcessEnv = getRuntimeExecutionEnv(
    process.env,
    getRuntimeContext()?.executionSettings,
  ),
): string | undefined {
  return env.HARUYUKI_MCP_AGENT_ID?.trim() || agentId;
}
