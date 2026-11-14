/**
 * Live progress events for an external coding worker (Claude Code / Codex).
 *
 * The stream sessions parse their native protocols; this module is the
 * protocol-neutral shape they emit, plus the one bridge that turns those
 * events into a task's structured `.jsonl` event log. Every hook is optional
 * and every call is best-effort: progress reporting must never change a
 * turn's outcome.
 */

import { recordTaskEvent } from "@/tools/impl/task-transcript";

/** One tool call a worker made, as parsed from its own stream. */
export interface ExternalToolCall {
  id: string;
  name: string;
  /** Raw arguments the worker passed to the tool. */
  input: unknown;
}

/** The result a worker received for one of its tool calls. */
export interface ExternalToolResult {
  toolCallId: string;
  isError: boolean;
  /** Tool output; strings are logged verbatim, anything else is encoded. */
  output: unknown;
}

/** Progress hooks for one external worker turn. */
export interface ExternalWorkerListeners {
  onToolCall?: (call: ExternalToolCall) => void;
  onToolResult?: (result: ExternalToolResult) => void;
  /** Assistant-visible text the worker emitted. */
  onText?: (text: string) => void;
}

/** Maximum characters kept from one tool result in the event log. */
const MAX_TOOL_RESULT_CHARS = 4_000;

/**
 * Invoke a progress listener, swallowing its failure. Listeners run inside
 * stream parsing, where a throw would take down the host turn.
 */
export function notifyListener<T>(
  listener: ((value: T) => void) | undefined,
  value: T,
): void {
  if (!listener) return;
  try {
    listener(value);
  } catch {
    // Progress display must not break the session.
  }
}

/** Serialize tool output for the event log, capped to keep lines bounded. */
function formatToolResultOutput(output: unknown): string {
  const text = typeof output === "string" ? output : stringifyOutput(output);
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  const dropped = text.length - MAX_TOOL_RESULT_CHARS;
  return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}… [${dropped} chars truncated]`;
}

function stringifyOutput(output: unknown): string {
  try {
    return JSON.stringify(output ?? "") ?? "";
  } catch {
    return "[unserializable tool output]";
  }
}

/**
 * Listeners that append every streamed worker event to the task's `.jsonl`
 * sidecar (`recordTaskEvent`). This is the only bridge between an external
 * worker stream and the task event log; callers that have no output file
 * simply never build it.
 */
export function createExternalTaskEventListeners(
  outputFile: string,
  parentAgentId: string | undefined,
): ExternalWorkerListeners {
  return {
    onToolCall: (call) =>
      recordTaskEvent(outputFile, parentAgentId, {
        type: "tool_call",
        id: call.id,
        name: call.name,
        input: call.input,
      }),
    onToolResult: (result) =>
      recordTaskEvent(outputFile, parentAgentId, {
        type: "tool_result",
        tool_call_id: result.toolCallId,
        is_error: result.isError,
        output: formatToolResultOutput(result.output),
      }),
    onText: (text) =>
      recordTaskEvent(outputFile, parentAgentId, { type: "text", text }),
  };
}
