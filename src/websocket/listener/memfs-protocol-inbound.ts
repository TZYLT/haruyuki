import type {
  DisableMemfsCommand,
  ResetMemfsCommand,
  SyncMemfsCommand,
} from "@/types/memfs-protocol";
import { isObjectRecord } from "./protocol-validation";

/**
 * Shape guards for the MemFS maintenance family.
 *
 * Every command is one agent id, so the envelope check is shared. There is no
 * content rule to defer to a handler: an unknown agent is answered by the
 * store, and an empty id is not addressable at all.
 */
function isMemfsCommandEnvelope(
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

export function isDisableMemfsCommand(
  value: unknown,
): value is DisableMemfsCommand {
  if (!isObjectRecord(value)) return false;
  return isMemfsCommandEnvelope(value, "disable_memfs");
}

export function isSyncMemfsCommand(value: unknown): value is SyncMemfsCommand {
  if (!isObjectRecord(value)) return false;
  return isMemfsCommandEnvelope(value, "sync_memfs");
}

export function isResetMemfsCommand(
  value: unknown,
): value is ResetMemfsCommand {
  if (!isObjectRecord(value)) return false;
  return isMemfsCommandEnvelope(value, "reset_memfs");
}
