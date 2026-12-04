export const APP_SERVER_PROTOCOL_VERSION = 1;

export interface AppServerInfoCommand {
  type: "app_server_info";
  /** Echoed back in the response for request correlation. */
  request_id: string;
}

export interface AppServerInfoResponseMessage {
  type: "app_server_info_response";
  request_id: string;
  /** Synchronous post-auth capability discovery has no domain failure variant. */
  success: true;
  backend: "local" | "api";
  letta_code_version: string;
  /** Wire value reported by the server; clients compare it with their supported version. */
  protocol_version: number;
  capabilities: {
    agent_management: boolean;
    conversation_management: boolean;
    memory_management: boolean;
    runtime_start: boolean;
    /** Agent-free conversation creation/resume, including the local backend. */
    agent_free_conversations?: boolean;
    launch_subagent?: boolean;
    runtime_workspace_sandbox?: boolean;
    runtime_external_tools_update?: boolean;
    structured_outputs?: boolean;
    /** `write_file` accepts `encoding: "base64"`, `append`, and `move_to`. */
    write_file_base64?: boolean;
    /**
     * Every `execute_command` is answered on `execute_command_response`, so a
     * caller can wait for its own `request_id` receipt. Mod-registered commands
     * are included; without the flag a client may run one on an engine that
     * only broadcasts the transcript frame and never answers.
     */
    mod_command_receipts?: boolean;
    split_channels: boolean;
  };
}

export function isAppServerInfoResponseMessage(
  message: unknown,
): message is AppServerInfoResponseMessage {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }

  const candidate = message as Record<string, unknown>;
  const capabilities = candidate.capabilities;
  if (
    !capabilities ||
    typeof capabilities !== "object" ||
    Array.isArray(capabilities)
  ) {
    return false;
  }

  const capabilityRecord = capabilities as Record<string, unknown>;
  return (
    candidate.type === "app_server_info_response" &&
    typeof candidate.request_id === "string" &&
    candidate.request_id.length > 0 &&
    candidate.success === true &&
    (candidate.backend === "local" || candidate.backend === "api") &&
    typeof candidate.letta_code_version === "string" &&
    typeof candidate.protocol_version === "number" &&
    Number.isInteger(candidate.protocol_version) &&
    typeof capabilityRecord.agent_management === "boolean" &&
    typeof capabilityRecord.conversation_management === "boolean" &&
    typeof capabilityRecord.memory_management === "boolean" &&
    typeof capabilityRecord.runtime_start === "boolean" &&
    (capabilityRecord.agent_free_conversations === undefined ||
      typeof capabilityRecord.agent_free_conversations === "boolean") &&
    (capabilityRecord.launch_subagent === undefined ||
      typeof capabilityRecord.launch_subagent === "boolean") &&
    (capabilityRecord.runtime_workspace_sandbox === undefined ||
      typeof capabilityRecord.runtime_workspace_sandbox === "boolean") &&
    (capabilityRecord.runtime_external_tools_update === undefined ||
      typeof capabilityRecord.runtime_external_tools_update === "boolean") &&
    (capabilityRecord.structured_outputs === undefined ||
      typeof capabilityRecord.structured_outputs === "boolean") &&
    (capabilityRecord.write_file_base64 === undefined ||
      typeof capabilityRecord.write_file_base64 === "boolean") &&
    (capabilityRecord.mod_command_receipts === undefined ||
      typeof capabilityRecord.mod_command_receipts === "boolean") &&
    typeof capabilityRecord.split_channels === "boolean"
  );
}
