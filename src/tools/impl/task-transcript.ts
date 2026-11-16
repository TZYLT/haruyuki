/**
 * Output-file transcript lines, result headers, and the structured event log
 * shared by the Agent task paths.
 *
 * The transcript lines are what a Task's `.log` file shows a human; the event
 * log is the machine-readable sibling (`<output>.jsonl`) that a later reader
 * replays to render a task's tool calls and text without re-parsing prose.
 */

import type { SubagentResult } from "@/agent/subagents";
import {
  captureSecretRedactions,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import { appendToOutputFile } from "./process_manager.js";

export function buildTaskResultHeader(
  subagentType: string,
  subagentId: string,
  result?: Pick<
    SubagentResult,
    "agentId" | "conversationId" | "runtimeSessionId"
  >,
  status?: "success" | "error",
): string {
  return [
    `subagent_type=${subagentType}`,
    `subagent_id=${subagentId}`,
    status ? `subagent_status=${status}` : undefined,
    result?.agentId ? `agent_id=${result.agentId}` : undefined,
    result?.conversationId
      ? `conversation_id=${result.conversationId}`
      : undefined,
    result?.runtimeSessionId
      ? `runtime_session_id=${result.runtimeSessionId}`
      : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

export function writeTaskTranscriptStart(
  outputFile: string,
  description: string,
  subagentType: string,
): void {
  appendToOutputFile(
    outputFile,
    `[Task started: ${description}]\n[subagent_type: ${subagentType}]\n\n`,
  );
}

export function writeTaskTranscriptResult(
  outputFile: string,
  result: SubagentResult,
  header: string,
  reportAlreadyWritten = false,
): void {
  if (result.success) {
    const report = reportAlreadyWritten ? "" : `${result.report}\n\n`;
    appendToOutputFile(outputFile, `${header}\n\n${report}[Task completed]\n`);
    return;
  }

  appendToOutputFile(
    outputFile,
    `${header ? `${header}\n\n` : ""}[error] ${result.error || "Subagent execution failed"}\n\n[Task failed]\n`,
  );
}

/**
 * One structured transcript event. `seq` is per event-log file and starts at
 * 1; `at` is an ISO timestamp. Optional fields are used per event type:
 *
 * - `tool_call`: `id`, `name`, `input`
 * - `tool_result`: `tool_call_id`, `name` (looked up from the matching call),
 *   `is_error`, `output`
 * - `text` / `reasoning`: `text`
 * - `notification`: `text`
 */
export type TaskEventType =
  | "tool_call"
  | "tool_result"
  | "text"
  | "reasoning"
  | "notification";

export type TaskEvent = {
  seq: number;
  at: string;
  type: TaskEventType;
  id?: string;
  name?: string;
  input?: unknown;
  tool_call_id?: string;
  is_error?: boolean;
  output?: string;
  text?: string;
};

/** Hard ceiling for one event log before it writes its terminal status line. */
export const TASK_EVENTS_MAX_BYTES = 256 * 1024 * 1024;

/** Base64 fragments longer than this are replaced, not written verbatim. */
const BASE64_CHUNK_THRESHOLD = 4096;

/** Maximum object/array nesting walked when trimming `input`. */
const BASE64_MAX_DEPTH = 16;

const DATA_URL_BASE64_PATTERN = /data:[^,\s]*;base64,([A-Za-z0-9+/]+={0,2})/g;
const BASE64_BLOB_PATTERN = new RegExp(
  `[A-Za-z0-9+/]{${BASE64_CHUNK_THRESHOLD + 1},}={0,2}`,
  "g",
);

const EVENT_LOG_FULL_STATUS_LINE = `${JSON.stringify({
  type: "status",
  status: "event_log_full",
})}\n`;

interface TaskEventLogState {
  seq: number;
  seen: Set<string>;
  toolNames: Map<string, string>;
  bytes: number;
  full: boolean;
}

/**
 * Per-event-log-file state: sequence counter, duplicate-frame guard, tool-name
 * lookup, and the byte budget, keyed by the `.jsonl` path.
 *
 * Bounded: a process that runs tasks all day would otherwise keep one entry per
 * task it has ever written, forever. The map is a true LRU — every recorded
 * event re-inserts its own entry — so the entry evicted first is the log that
 * has gone longest without a write, which is a finished task, not a live one.
 */
const taskEventLogStates = new Map<string, TaskEventLogState>();

/** How many event logs one process remembers the state of. */
export const MAX_TRACKED_EVENT_LOGS = 512;

let taskEventsMaxBytesOverride: number | undefined;

/**
 * Test-only override for the event-log byte ceiling. Pass `undefined` to
 * restore `TASK_EVENTS_MAX_BYTES`.
 */
export function __setTaskEventsMaxBytesForTest(n: number | undefined): void {
  taskEventsMaxBytesOverride = n;
}

/** Test-only view of how many event logs this process is tracking. */
export function __trackedTaskEventLogCountForTest(): number {
  return taskEventLogStates.size;
}

/** Test-only reset so one case's state cannot leak into the next. */
export function __clearTaskEventLogStatesForTest(): void {
  taskEventLogStates.clear();
}

/**
 * The event log that sits next to a task transcript: `task.log` →
 * `task.jsonl`. A path without the `.log` suffix gains one.
 */
export function taskEventsFileFor(outputFile: string): string {
  if (outputFile.endsWith(".log")) {
    return `${outputFile.slice(0, -".log".length)}.jsonl`;
  }
  return `${outputFile}.jsonl`;
}

/**
 * Append one structured event to the task's `.jsonl` sidecar.
 *
 * Secrets are scrubbed with the agent-scoped redaction map, repeated stream
 * frames are dropped, oversized base64 payloads are elided, and every failure
 * (including a full log or an unreachable path) degrades silently: this runs
 * inside streaming callbacks, where throwing would take down the host turn.
 */
export function recordTaskEvent(
  outputFile: string,
  parentAgentId: string | undefined,
  event: Omit<TaskEvent, "seq" | "at">,
): void {
  const eventsFile = taskEventsFileFor(outputFile);
  const state = getTaskEventLogState(eventsFile);
  if (state.full) return;

  const dedupeKey = taskEventDedupeKey(event);
  if (dedupeKey) {
    if (state.seen.has(dedupeKey)) return;
    state.seen.add(dedupeKey);
  }
  if (event.type === "tool_call" && event.id && event.name) {
    state.toolNames.set(event.id, event.name);
  }

  const payload: TaskEvent = {
    seq: state.seq + 1,
    at: new Date().toISOString(),
    ...event,
  };
  if (payload.type === "tool_result" && payload.tool_call_id) {
    const name = payload.name ?? state.toolNames.get(payload.tool_call_id);
    if (name) payload.name = name;
  }
  if (payload.input !== undefined) {
    payload.input = omitLargeBase64InValue(payload.input);
  }

  let line: string;
  try {
    const json = JSON.stringify(payload);
    line = `${scrubSecretsFromString(
      json,
      captureSecretRedactions({}, parentAgentId),
    )}\n`;
  } catch {
    return;
  }

  const bytes = Buffer.byteLength(line, "utf8");
  if (state.bytes + bytes > taskEventsMaxBytes()) {
    markTaskEventLogFull(eventsFile, state);
    return;
  }
  if (appendToOutputFile(eventsFile, line)) {
    state.bytes += bytes;
    state.seq += 1;
  }
}

function taskEventsMaxBytes(): number {
  return taskEventsMaxBytesOverride ?? TASK_EVENTS_MAX_BYTES;
}

function getTaskEventLogState(eventsFile: string): TaskEventLogState {
  const existing = taskEventLogStates.get(eventsFile);
  if (existing) {
    // Re-insert so Map iteration order stays least-recently-written first.
    taskEventLogStates.delete(eventsFile);
    taskEventLogStates.set(eventsFile, existing);
    return existing;
  }
  const state: TaskEventLogState = {
    seq: 0,
    seen: new Set<string>(),
    toolNames: new Map<string, string>(),
    bytes: 0,
    full: false,
  };
  taskEventLogStates.set(eventsFile, state);
  if (taskEventLogStates.size > MAX_TRACKED_EVENT_LOGS) {
    const oldest = taskEventLogStates.keys().next();
    if (!oldest.done) taskEventLogStates.delete(oldest.value);
  }
  return state;
}

/**
 * The duplicate key for a streamed frame: a tool call is identified by its
 * `id`, a result by the call it answers. Text/reasoning/notification events
 * carry no stable identity and are always written.
 */
function taskEventDedupeKey(
  event: Omit<TaskEvent, "seq" | "at">,
): string | undefined {
  if (event.type === "tool_call" && event.id) return `call:${event.id}`;
  if (event.type === "tool_result" && event.tool_call_id) {
    return `result:${event.tool_call_id}`;
  }
  return undefined;
}

/**
 * Write the terminal status line exactly once and stop recording. If the write
 * fails the file simply has no status line; the log stays at its byte ceiling.
 */
function markTaskEventLogFull(
  eventsFile: string,
  state: TaskEventLogState,
): void {
  state.full = true;
  if (appendToOutputFile(eventsFile, EVENT_LOG_FULL_STATUS_LINE)) {
    state.bytes += Buffer.byteLength(EVENT_LOG_FULL_STATUS_LINE, "utf8");
  }
}

function base64DecodedBytes(payload: string): number {
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - padding;
}

/**
 * Replace long base64/data-URL payloads with a byte-count placeholder. Tool
 * arguments frequently carry screenshots or file payloads; writing them
 * verbatim multiplies the log size for no replay value.
 */
function omitLargeBase64(text: string): string {
  return text
    .replace(DATA_URL_BASE64_PATTERN, (match: string, payload: string) =>
      payload.length > BASE64_CHUNK_THRESHOLD
        ? `[base64 omitted: ${base64DecodedBytes(payload)} bytes]`
        : match,
    )
    .replace(
      BASE64_BLOB_PATTERN,
      (blob: string) => `[base64 omitted: ${base64DecodedBytes(blob)} bytes]`,
    );
}

function omitLargeBase64InValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return omitLargeBase64(value);
  if (
    depth >= BASE64_MAX_DEPTH ||
    value === null ||
    typeof value !== "object"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => omitLargeBase64InValue(item, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = omitLargeBase64InValue(item, depth + 1);
  }
  return result;
}
