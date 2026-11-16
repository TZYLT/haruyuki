import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubagentResult } from "@/agent/subagents";
import { createBackgroundOutputFile } from "@/tools/impl/process_manager";
import {
  __clearTaskEventLogStatesForTest,
  __setTaskEventsMaxBytesForTest,
  __trackedTaskEventLogCountForTest,
  buildTaskResultHeader,
  MAX_TRACKED_EVENT_LOGS,
  recordTaskEvent,
  type TaskEvent,
  taskEventsFileFor,
  writeTaskTranscriptResult,
  writeTaskTranscriptStart,
} from "@/tools/impl/task-transcript";

/**
 * `task-transcript` owns a Task's human transcript lines and the machine
 * readable `.jsonl` event sidecar. Both writers append to plain files, so every
 * test runs against a throwaway `HARUYUKI_HOME` / `HARUYUKI_SCRATCHPAD` and
 * never touches the real harness home.
 */

const tempRoot = mkdtempSync(join(tmpdir(), "task-transcript-test-"));
const previousHome = process.env.HARUYUKI_HOME;
const previousScratchpad = process.env.HARUYUKI_SCRATCHPAD;
const previousApiKey = process.env.LETTA_API_KEY;

beforeEach(() => {
  process.env.HARUYUKI_HOME = join(tempRoot, "home");
  process.env.HARUYUKI_SCRATCHPAD = join(tempRoot, "scratch");
});

afterEach(() => {
  __setTaskEventsMaxBytesForTest(undefined);
  if (previousApiKey === undefined) delete process.env.LETTA_API_KEY;
  else process.env.LETTA_API_KEY = previousApiKey;
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHome;
  if (previousScratchpad === undefined) delete process.env.HARUYUKI_SCRATCHPAD;
  else process.env.HARUYUKI_SCRATCHPAD = previousScratchpad;
  rmSync(tempRoot, { recursive: true, force: true });
});

function newTranscript(name: string): string {
  return createBackgroundOutputFile(name);
}

function readEvents(outputFile: string): string {
  const eventsFile = taskEventsFileFor(outputFile);
  return existsSync(eventsFile) ? readFileSync(eventsFile, "utf8") : "";
}

function readEventLines(outputFile: string): string[] {
  return readEvents(outputFile)
    .split("\n")
    .filter((line) => line.length > 0);
}

function readEventObjects(outputFile: string): TaskEvent[] {
  return readEventLines(outputFile).map(
    (line) => JSON.parse(line) as TaskEvent,
  );
}

describe("transcript lines", () => {
  test("buildTaskResultHeader fills only the fields it was given", () => {
    expect(buildTaskResultHeader("general-purpose", "subagent_1")).toBe(
      "subagent_type=general-purpose subagent_id=subagent_1",
    );
    expect(
      buildTaskResultHeader(
        "general-purpose",
        "subagent_1",
        {
          agentId: "agent_1",
          conversationId: "conv_1",
          runtimeSessionId: "runtime_1",
        },
        "success",
      ),
    ).toBe(
      "subagent_type=general-purpose subagent_id=subagent_1 subagent_status=success agent_id=agent_1 conversation_id=conv_1 runtime_session_id=runtime_1",
    );
  });

  test("writeTaskTranscriptStart writes the started/subagent_type lines", () => {
    const outputFile = newTranscript("task_start");
    writeTaskTranscriptStart(outputFile, "Find auth code", "general-purpose");
    expect(readFileSync(outputFile, "utf8")).toBe(
      "[Task started: Find auth code]\n[subagent_type: general-purpose]\n\n",
    );
  });

  test("writeTaskTranscriptResult writes the report and completion marker", () => {
    const outputFile = newTranscript("task_result_ok");
    const result = {
      success: true,
      report: "Found it",
    } as SubagentResult;
    writeTaskTranscriptResult(outputFile, result, "header=1");
    expect(readFileSync(outputFile, "utf8")).toBe(
      "header=1\n\nFound it\n\n[Task completed]\n",
    );
  });

  test("writeTaskTranscriptResult skips an already-written report", () => {
    const outputFile = newTranscript("task_result_dup");
    const result = { success: true, report: "Found it" } as SubagentResult;
    writeTaskTranscriptResult(outputFile, result, "header=1", true);
    expect(readFileSync(outputFile, "utf8")).toBe(
      "header=1\n\n[Task completed]\n",
    );
  });

  test("writeTaskTranscriptResult writes the failure shape", () => {
    const outputFile = newTranscript("task_result_error");
    const result = {
      success: false,
      report: "",
      error: "boom",
    } as SubagentResult;
    writeTaskTranscriptResult(outputFile, result, "header=1");
    expect(readFileSync(outputFile, "utf8")).toBe(
      "header=1\n\n[error] boom\n\n[Task failed]\n",
    );

    const headerlessFile = newTranscript("task_result_error_headerless");
    writeTaskTranscriptResult(headerlessFile, result, "");
    expect(readFileSync(headerlessFile, "utf8")).toBe(
      "[error] boom\n\n[Task failed]\n",
    );
  });
});

describe("taskEventsFileFor", () => {
  test("replaces a .log suffix and appends otherwise", () => {
    expect(taskEventsFileFor("/tmp/task_1.log")).toBe("/tmp/task_1.jsonl");
    expect(taskEventsFileFor("/tmp/task_1.txt")).toBe("/tmp/task_1.txt.jsonl");
    expect(taskEventsFileFor("/tmp/task_1.jsonl")).toBe(
      "/tmp/task_1.jsonl.jsonl",
    );
  });
});

describe("recordTaskEvent", () => {
  test("assigns a monotonic per-file seq and an ISO timestamp", () => {
    const outputFile = newTranscript("task_events_seq");
    recordTaskEvent(outputFile, undefined, { type: "text", text: "one" });
    recordTaskEvent(outputFile, undefined, { type: "reasoning", text: "two" });
    recordTaskEvent(outputFile, undefined, {
      type: "notification",
      text: "three",
    });

    const events = readEventObjects(outputFile);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    for (const event of events) {
      expect(new Date(event.at).toISOString()).toBe(event.at);
    }
    // Events go to the `.jsonl` sidecar, never into the human transcript.
    expect(readFileSync(outputFile, "utf8")).toBe("");
  });

  test("drops repeated tool_call frames with the same id", () => {
    const outputFile = newTranscript("task_events_dedupe_call");
    const call = {
      type: "tool_call" as const,
      id: "call_1",
      name: "Bash",
      input: { command: "ls" },
    };
    recordTaskEvent(outputFile, undefined, call);
    recordTaskEvent(outputFile, undefined, call);

    const events = readEventObjects(outputFile);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("tool_call");
  });

  test("drops repeated tool_result frames and fills the tool name", () => {
    const outputFile = newTranscript("task_events_dedupe_result");
    recordTaskEvent(outputFile, undefined, {
      type: "tool_call",
      id: "call_2",
      name: "Read",
      input: { file_path: "a.ts" },
    });
    recordTaskEvent(outputFile, undefined, {
      type: "tool_result",
      tool_call_id: "call_2",
      output: "file body",
    });
    recordTaskEvent(outputFile, undefined, {
      type: "tool_result",
      tool_call_id: "call_2",
      output: "file body",
    });

    const events = readEventObjects(outputFile);
    expect(events).toHaveLength(2);
    expect(events[1]?.name).toBe("Read");
    expect(events[1]?.tool_call_id).toBe("call_2");
  });

  test("keeps text and reasoning frames that share content", () => {
    const outputFile = newTranscript("task_events_text_repeat");
    recordTaskEvent(outputFile, undefined, { type: "text", text: "same" });
    recordTaskEvent(outputFile, undefined, { type: "text", text: "same" });
    expect(readEventObjects(outputFile)).toHaveLength(2);
  });

  test("scrubs secret values before writing", () => {
    const secret = "sk-live-0123456789abcdef";
    process.env.LETTA_API_KEY = secret;
    const outputFile = newTranscript("task_events_secret");
    recordTaskEvent(outputFile, undefined, {
      type: "text",
      text: `the key is ${secret}`,
    });

    const raw = readEvents(outputFile);
    expect(raw).not.toContain(secret);
    expect(raw).toContain("LETTA_API_KEY=<REDACTED>");
  });

  test("elides long base64 payloads in tool input", () => {
    const outputFile = newTranscript("task_events_base64");
    const payload = "A".repeat(5000);
    recordTaskEvent(outputFile, undefined, {
      type: "tool_call",
      id: "call_img",
      name: "Read",
      input: {
        file_path: "screenshot.png",
        data: `data:image/png;base64,${payload}`,
      },
    });

    const raw = readEvents(outputFile);
    expect(raw).not.toContain(payload);
    expect(raw).toContain("[base64 omitted: 3750 bytes]");
    const [event] = readEventObjects(outputFile);
    expect(event?.input).toEqual({
      file_path: "screenshot.png",
      data: "[base64 omitted: 3750 bytes]",
    });
  });

  test("elides bare long base64 blobs and keeps short ones", () => {
    const outputFile = newTranscript("task_events_base64_bare");
    recordTaskEvent(outputFile, undefined, {
      type: "tool_call",
      id: "call_blob",
      name: "Write",
      input: {
        blob: "B".repeat(4100),
        exact: "C".repeat(4096),
        small: "aGVsbG8=",
      },
    });

    const [event] = readEventObjects(outputFile);
    expect(event?.input).toEqual({
      blob: "[base64 omitted: 3075 bytes]",
      exact: "C".repeat(4096),
      small: "aGVsbG8=",
    });
  });

  test("writes one status line at the byte ceiling and then stops", () => {
    const outputFile = newTranscript("task_events_cap");
    __setTaskEventsMaxBytesForTest(150);
    for (let index = 0; index < 5; index += 1) {
      recordTaskEvent(outputFile, undefined, {
        type: "text",
        text: "x".repeat(40),
      });
    }

    const lines = readEventLines(outputFile);
    expect(
      lines.filter((line) => line.includes('"status":"event_log_full"')),
    ).toHaveLength(1);
    expect(lines.at(-1)).toBe('{"type":"status","status":"event_log_full"}');

    const lineCount = lines.length;
    recordTaskEvent(outputFile, undefined, { type: "text", text: "after" });
    expect(readEventLines(outputFile)).toHaveLength(lineCount);
  });

  test("does not throw when the event log cannot be appended", () => {
    const missing = join(tempRoot, "no-such-dir", "task_missing.log");
    expect(() =>
      recordTaskEvent(missing, undefined, { type: "text", text: "lost" }),
    ).not.toThrow();
    expect(() =>
      writeTaskTranscriptStart(missing, "desc", "general-purpose"),
    ).not.toThrow();
    expect(() =>
      writeTaskTranscriptResult(
        missing,
        { success: false, error: "boom" } as SubagentResult,
        "header",
      ),
    ).not.toThrow();
  });

  test("stops tracking event logs past the retained limit", () => {
    __clearTaskEventLogStatesForTest();
    try {
      for (let index = 0; index < MAX_TRACKED_EVENT_LOGS; index += 1) {
        recordTaskEvent(newTranscript(`task_events_lru_${index}`), undefined, {
          type: "text",
          text: "x",
        });
      }
      expect(__trackedTaskEventLogCountForTest()).toBe(MAX_TRACKED_EVENT_LOGS);

      // One more log evicts the least recently written one, not the newest.
      const newest = newTranscript("task_events_lru_newest");
      recordTaskEvent(newTranscript("task_events_lru_extra"), undefined, {
        type: "text",
        text: "x",
      });
      expect(__trackedTaskEventLogCountForTest()).toBe(MAX_TRACKED_EVENT_LOGS);

      // A log that is still being written keeps its state: the sequence number
      // continues instead of restarting at 1.
      recordTaskEvent(newest, undefined, { type: "text", text: "first" });
      recordTaskEvent(newest, undefined, { type: "text", text: "second" });
      expect(readEventObjects(newest).map((event) => event.seq)).toEqual([
        1, 2,
      ]);
    } finally {
      __clearTaskEventLogStatesForTest();
    }
  });
});
