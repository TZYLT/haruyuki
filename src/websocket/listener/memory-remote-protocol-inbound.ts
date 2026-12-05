import type {
  MemoryRemotePushCommand,
  MemoryRemoteSetCommand,
  MemoryRemoteStatusCommand,
  MemoryRemoteUnsetCommand,
} from "@/types/memory-remote-protocol";
import { isObjectRecord } from "./protocol-validation";

/**
 * Shape guards for the memory-repository remote family.
 *
 * Content rules stay in the handler, where they can be answered with a reason:
 * an empty or over-long URL is a user-facing refusal, not an unparseable frame.
 * The guard only requires the fields the type names.
 */
function isRemoteEnvelope(
  value: Record<string, unknown>,
  type: string,
): boolean {
  return (
    value.type === type &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0 &&
    typeof value.agent_id === "string" &&
    value.agent_id.trim().length > 0
  );
}

export function isMemoryRemoteSetCommand(
  value: unknown,
): value is MemoryRemoteSetCommand {
  if (!isObjectRecord(value)) return false;
  return (
    isRemoteEnvelope(value, "memory_remote_set") &&
    typeof value.url === "string"
  );
}

export function isMemoryRemoteUnsetCommand(
  value: unknown,
): value is MemoryRemoteUnsetCommand {
  if (!isObjectRecord(value)) return false;
  return isRemoteEnvelope(value, "memory_remote_unset");
}

export function isMemoryRemoteStatusCommand(
  value: unknown,
): value is MemoryRemoteStatusCommand {
  if (!isObjectRecord(value)) return false;
  return isRemoteEnvelope(value, "memory_remote_status");
}

export function isMemoryRemotePushCommand(
  value: unknown,
): value is MemoryRemotePushCommand {
  if (!isObjectRecord(value)) return false;
  return isRemoteEnvelope(value, "memory_remote_push");
}
