import type { AgentRuntimeScope } from "./runtime-scope";

/**
 * Read-only workflow run listing over the app-server protocol.
 *
 * The TUI reads the in-process run registry directly; a desktop or panel client
 * cannot. `workflow_executions_list` exposes the same retained runs for one
 * conversation: what the registry still holds, without a start, stop or delete
 * verb and without a durable run history (that is a later task).
 *
 * Retention is the registry's, not this command's: a finished run stays
 * readable for {@link WORKFLOW_FINISHED_RUN_RETENTION_MS} after `finished_at_ms`
 * and then disappears. `retention_ms` on the response says how long, so a
 * client can distinguish "never ran here" from "ran, finished, aged out"
 * instead of presenting the second as an empty list.
 */

/** One spawned agent of a run, as the registry tracks it. */
export interface WorkflowAgentWire {
  /** Zero-based launch order; the list is sorted by it. */
  call_index: number;
  label: string;
  phase: string | null;
  status: "queued" | "running" | "done" | "error";
  detail?: string;
  duration_ms?: number;
  /** Cumulative for this agent, not for the run. */
  total_tokens?: number;
}

/** One pipeline phase with the agents that reported it. */
export interface WorkflowPhaseWire {
  title: string;
  agents: WorkflowAgentWire[];
}

/**
 * One retained run.
 *
 * Field names mirror the engine's snapshot so a client does not translate:
 * `task_id` is the id the Workflow tool returned, and it is also the id of the
 * run's background-process entry, so the two surfaces address the same run.
 */
export interface WorkflowExecutionWire {
  task_id: string;
  name: string;
  description: string;
  /** `completed` and `failed` are terminal; only they carry `finished_at_ms`. */
  status: "running" | "completed" | "failed";
  started_at_ms: number;
  /** Epoch ms, or `null` while the run is still going. */
  finished_at_ms: number | null;
  /** Elapsed so far (running) or total (finished). */
  duration_ms: number;
  agents_total: number;
  agents_done: number;
  agents_failed: number;
  agents_running: number;
  /** Run total: decision tokens plus the sum of the agents' own usage. */
  total_tokens: number;
  /** Where the script, journal and output file live. */
  execution_dir: string;
  /** The run's progress log; readable through `read_file`. */
  output_file: string;
  error: string | null;
  phases: WorkflowPhaseWire[];
  /** The tail of the run's progress lines, oldest first. */
  logs: string[];
}

/**
 * Read the retained runs of one conversation.
 *
 * `runtime` is required and exact: the reply contains runs whose owner is this
 * agent *and* this conversation. A run started without a conversation scope
 * belongs to no scope and is never returned. There is no "all runs" form —
 * reading across conversations would hand a client another conversation's
 * activity.
 */
export interface WorkflowExecutionsListCommand {
  type: "workflow_executions_list";
  request_id: string;
  runtime: AgentRuntimeScope;
}

/**
 * The list, or a refusal.
 *
 * `runs` is always present so an empty window is `success: true, runs: []`,
 * never a missing field; a failure carries empty `runs` plus `error`.
 */
export interface WorkflowExecutionsListResponseMessage {
  type: "workflow_executions_list_response";
  request_id: string;
  success: boolean;
  /** Oldest first, matching the registry's own order. */
  runs: WorkflowExecutionWire[];
  /**
   * How long a finished run stays in this list, in ms. Sent on every reply
   * (including failures) so a client can explain an aged-out run without a
   * second round trip; it is the registry's constant, not a per-run value.
   */
  retention_ms: number;
  error?: string;
}
