import type { AgentRuntimeScope } from "./runtime-scope";

/** The public launch arguments shared by Agent and App Server clients. */
export interface SubagentLaunchArgs {
  subagent_type?: string;
  prompt: string;
  description: string;
  /** Identity of the initial assignment input, not the launch command request_id. */
  client_message_id?: string;
  /**
   * The external coding CLI's own model selector for `claude-code` / `codex`
   * (forwarded as `claude --model <value>`). Letta subagents have no model of
   * their own: they inherit the parent conversation's model, and passing this
   * for any other subagent_type is rejected at launch.
   */
  model?: string;
  agent_id?: string;
  conversation_id?: string;
  computer?: string;
  mcp?: {
    inherit: boolean;
    servers?: string[];
  };
  max_turns?: number;
  /**
   * Fork copy mode, honoured only by a `fork: true` subagent (the same enum and
   * validation as the Task tool): `inherited-history` (default, full history) or
   * `inherited-context` (context only). `standalone` is a valid provenance mode
   * but rejected here, because a deployed Task always has a parent.
   */
  context_mode?: "inherited-history" | "inherited-context";
}

export type SubagentLaunchResult =
  | {
      success: true;
      task_id: string;
      output_file: string;
      agent_id: string | null;
      conversation_id: string | null;
    }
  | { success: false; error: string };

export interface LaunchSubagentCommand {
  type: "launch_subagent";
  request_id: string;
  /** Parent conversation, used for launch context and completion notifications. */
  runtime: AgentRuntimeScope;
  args: SubagentLaunchArgs;
  /** The originating Agent or external-tool call, when present. */
  tool_call_id?: string;
}

export type LaunchSubagentResponse = SubagentLaunchResult & {
  type: "launch_subagent_response";
  request_id: string;
};
