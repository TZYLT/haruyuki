import type {
  HooksConfigGetCommand,
  HooksConfigSetCommand,
} from "@/types/hooks-protocol";

/**
 * Envelope-only guards for the hooks configuration family.
 *
 * The guards claim the discriminant, the request id and that a scope was sent —
 * not that its value is one of the three layers, and nothing about `hooks`.
 * That split keeps a bad frame answerable: the handler refuses an unknown scope
 * or a malformed configuration with `success:false`, instead of the parser
 * dropping the frame as unknown and leaving the client to time out.
 */
function hasHooksEnvelope(
  value: unknown,
  type: "hooks_config_get" | "hooks_config_set",
): value is Record<string, unknown> & {
  request_id: string;
  scope: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === type &&
    typeof candidate.request_id === "string" &&
    candidate.request_id.length > 0 &&
    typeof candidate.scope === "string"
  );
}

export function isHooksConfigGetCommand(
  value: unknown,
): value is HooksConfigGetCommand {
  return hasHooksEnvelope(value, "hooks_config_get");
}

export function isHooksConfigSetCommand(
  value: unknown,
): value is HooksConfigSetCommand {
  return hasHooksEnvelope(value, "hooks_config_set");
}
