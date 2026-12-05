import type {
  McpServersGetCommand,
  McpServersSetCommand,
} from "@/types/mcp-protocol";

/**
 * Envelope-only guards for the local MCP configuration family.
 *
 * The guards claim the discriminant, the request id and the agent the list
 * belongs to, and nothing about `servers`. That split is deliberate: a frame
 * whose list is malformed is still this family's frame, so the handler answers
 * it with a refusal instead of the parser dropping it as unknown and leaving
 * the client to time out on a request it can never correlate.
 */
function hasMcpEnvelope(
  value: unknown,
  type: "mcp_servers_get" | "mcp_servers_set",
): value is Record<string, unknown> & {
  request_id: string;
  agent_id: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === type &&
    typeof candidate.request_id === "string" &&
    candidate.request_id.length > 0 &&
    typeof candidate.agent_id === "string" &&
    candidate.agent_id.length > 0
  );
}

export function isMcpServersGetCommand(
  value: unknown,
): value is McpServersGetCommand {
  return hasMcpEnvelope(value, "mcp_servers_get");
}

export function isMcpServersSetCommand(
  value: unknown,
): value is McpServersSetCommand {
  return hasMcpEnvelope(value, "mcp_servers_set");
}
