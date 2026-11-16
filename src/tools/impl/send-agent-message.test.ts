/**
 * `SendAgentMessage` — target resolution, delivery states, refusals and
 * idempotency (U-22a/U-22b).
 *
 * The in-process runtime wiring is pinned in
 * `websocket/listener/process-services.test.ts`; here the delivery seam is
 * injected, so these cases pin what the tool owns: the addressee resolves from
 * arguments or the parent environment, an in-process target is queued without a
 * note, the notes queue is the fallback and the only deduped path, a message to
 * yourself and a forwarded forward are refused, and the forwarded marker is read
 * from the turn's execution settings. `HARUYUKI_HOME` is a fresh temp directory
 * per case and the environment is passed in, so nothing touches the operator's
 * real harness home or the ambient process environment.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_NOTE_MAX_TEXT_CHARS,
  getAgentNotesPath,
  listAgentNotes,
} from "@/agent/agent-notes";
import { runWithRuntimeContext } from "@/runtime-context";
import type { RuntimeExecutionSettings } from "@/runtime-execution-settings";
import { send_agent_message } from "@/tools/impl/send-agent-message";
import {
  type AgentMessageDelivery,
  clearDeliveredAgentMessages,
  setAgentMessageDeliverer,
} from "@/utils/agent-message-delivery";

const SENDER = "agent-local-child";
const PARENT = "agent-local-parent";
const PARENT_CONVERSATION = "local-conv-parent";

let homeDir: string;
let previousHaruyukiHome: string | undefined;

beforeEach(async () => {
  previousHaruyukiHome = process.env.HARUYUKI_HOME;
  homeDir = await mkdtemp(join(tmpdir(), "haruyuki-send-agent-message-"));
  process.env.HARUYUKI_HOME = homeDir;
  // Channel A remembers delivered keys process-wide; each case starts clean.
  clearDeliveredAgentMessages();
});

afterEach(async () => {
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  await rm(homeDir, { recursive: true, force: true });
  setAgentMessageDeliverer(null);
  clearDeliveredAgentMessages();
});

function childEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HARUYUKI_AGENT_ID: SENDER,
    HARUYUKI_CONVERSATION_ID: "local-conv-child",
    HARUYUKI_PARENT_AGENT_ID: PARENT,
    HARUYUKI_PARENT_CONVERSATION_ID: PARENT_CONVERSATION,
    HARUYUKI_TURN_ID: "turn-1",
    ...overrides,
  };
}

function run(
  args: { message?: unknown; agent_id?: unknown; conversation_id?: unknown },
  env: NodeJS.ProcessEnv,
) {
  return send_agent_message(args, { env });
}

function executionSettings(
  overrides: Partial<RuntimeExecutionSettings> = {},
): RuntimeExecutionSettings {
  return {
    allowed_tools: [],
    disallowed_tools: [],
    disable_memory_guard: false,
    ...overrides,
  };
}

describe("target resolution", () => {
  test("defaults to the parent agent and its conversation", async () => {
    const result = await run(
      { message: "  the migration is done  " },
      childEnv(),
    );
    expect(result.status).toBe("success");
    expect(result.delivered).toBe("notes");
    expect(result.target).toEqual({
      agentId: PARENT,
      conversationId: PARENT_CONVERSATION,
    });
    expect(result.duplicate).toBe(false);
    expect(result.noteId).toMatch(/^note-[0-9a-f]{8}$/);

    const notes = await listAgentNotes(PARENT);
    expect(notes).toHaveLength(1);
    const note = notes[0];
    expect(note?.id).toBe(result.noteId);
    expect(note?.fromAgentId).toBe(SENDER);
    expect(note?.fromConversationId).toBe("local-conv-child");
    expect(note?.hop).toBe(1);
    expect(note?.text).toBe("the migration is done");
  });

  test("addresses an explicit sibling agent by agent_id", async () => {
    const result = await run(
      { message: "can you take the review?", agent_id: "agent-local-sibling" },
      childEnv(),
    );
    expect(result.status).toBe("success");
    expect(result.target).toEqual({ agentId: "agent-local-sibling" });
    expect(await listAgentNotes("agent-local-sibling")).toHaveLength(1);
    // The parent's queue was not touched.
    expect(await listAgentNotes(PARENT)).toEqual([]);
  });

  test("addresses a conversation together with its agent", async () => {
    const result = await run(
      {
        message: "follow-up on the thread",
        agent_id: "agent-local-sibling",
        conversation_id: "conv-abc123",
      },
      childEnv(),
    );
    expect(result.status).toBe("success");
    expect(result.target).toEqual({
      agentId: "agent-local-sibling",
      conversationId: "conv-abc123",
    });
    expect(await listAgentNotes("agent-local-sibling")).toHaveLength(1);
  });

  test("a conversation-only target resolves when it is the parent conversation", async () => {
    const result = await run(
      {
        message: "reply into the parent thread",
        conversation_id: PARENT_CONVERSATION,
      },
      childEnv(),
    );
    expect(result.status).toBe("success");
    expect(result.target).toEqual({
      agentId: PARENT,
      conversationId: PARENT_CONVERSATION,
    });
    expect(await listAgentNotes(PARENT)).toHaveLength(1);
  });

  test("a conversation-only target that names no known agent is refused", async () => {
    const result = await run(
      { message: "hello", conversation_id: "local-conv-someone-else" },
      childEnv(),
    );
    expect(result.status).toBe("error");
    expect(result.content).toContain("does not say which agent");
    expect(result.delivered).toBeUndefined();
  });

  test("no parent and no explicit target is refused", async () => {
    const result = await run(
      { message: "hello" },
      { HARUYUKI_AGENT_ID: SENDER, HARUYUKI_TURN_ID: "turn-1" },
    );
    expect(result.status).toBe("error");
    expect(result.content).toContain("no parent or target");
  });

  test("an invalid explicit agent id is refused with the shared validator's text", async () => {
    const result = await run(
      { message: "hello", agent_id: "not-an-agent" },
      childEnv(),
    );
    expect(result.status).toBe("error");
    expect(result.content).toContain("Invalid agent ID");
  });

  test("an external worker id is refused as out of scope, not as malformed", async () => {
    // Claude Code / Codex / OpenCode workers are steered through their own
    // session helpers; the note queue is keyed by a haruyuki agent, so a
    // `claude_…` id must never reach it — and the model must be told why.
    for (const agentId of [
      "claude_5f2e1c1d-0000-4a00-8000-000000000000",
      "codex_5f2e1c1d-0000-4a00-8000-000000000000",
      "opencode_ses_abc123",
    ]) {
      const result = await run(
        { message: "hello", agent_id: agentId },
        childEnv(),
      );
      expect(result.status).toBe("error");
      expect(result.content).toContain("external coding worker");
      expect(await listAgentNotes(PARENT)).toEqual([]);
    }
  });
});

describe("refusals", () => {
  test("refuses to message the calling agent itself", async () => {
    const result = await run(
      { message: "note to self", agent_id: SENDER },
      childEnv(),
    );
    expect(result.status).toBe("error");
    expect(result.content).toContain("yourself");
    expect(await listAgentNotes(SENDER)).toEqual([]);
  });

  test("refuses to forward a message that already arrived as a forward", async () => {
    const result = await run(
      { message: "pass it on" },
      childEnv({ HARUYUKI_AGENT_MESSAGE_HOP: "1" }),
    );
    expect(result.status).toBe("error");
    expect(result.content).toContain(
      "a forwarded message cannot be forwarded again",
    );
    expect(await listAgentNotes(PARENT)).toEqual([]);
  });

  test("hop 0 is a direct send and records hop 1", async () => {
    const result = await run(
      { message: "direct" },
      childEnv({ HARUYUKI_AGENT_MESSAGE_HOP: "0" }),
    );
    expect(result.status).toBe("success");
    expect((await listAgentNotes(PARENT))[0]?.hop).toBe(1);
  });

  test("refuses an empty and an over-limit message", async () => {
    const empty = await run({ message: "   " }, childEnv());
    expect(empty.status).toBe("error");
    expect(empty.content).toContain("must not be empty");

    const tooLong = await run(
      { message: "x".repeat(AGENT_NOTE_MAX_TEXT_CHARS + 1) },
      childEnv(),
    );
    expect(tooLong.status).toBe("error");
    expect(tooLong.content).toContain(String(AGENT_NOTE_MAX_TEXT_CHARS));

    const missing = await run({}, childEnv());
    expect(missing.status).toBe("error");
    expect(missing.content).toContain('"message" is required');
    expect(await listAgentNotes(PARENT)).toEqual([]);
  });

  test("refuses when the calling agent is unknown", async () => {
    const result = await run(
      { message: "hello" },
      {
        HARUYUKI_PARENT_AGENT_ID: PARENT,
        HARUYUKI_PARENT_CONVERSATION_ID: PARENT_CONVERSATION,
      },
    );
    expect(result.status).toBe("error");
    expect(result.content).toContain("no agent identity");
    expect(await listAgentNotes(PARENT)).toEqual([]);
  });
});

describe("idempotency", () => {
  test("a retried send writes one note and reports the duplicate", async () => {
    const first = await run({ message: "the build is green" }, childEnv());
    const second = await run({ message: "the build is green" }, childEnv());

    expect(first.status).toBe("success");
    expect(first.duplicate).toBe(false);
    expect(second.status).toBe("success");
    expect(second.duplicate).toBe(true);
    expect(second.noteId).toBe(first.noteId);
    expect(await listAgentNotes(PARENT)).toHaveLength(1);
  });

  test("a different turn with the same text is a new message", async () => {
    await run({ message: "ping" }, childEnv());
    await run({ message: "ping" }, childEnv({ HARUYUKI_TURN_ID: "turn-2" }));
    expect(await listAgentNotes(PARENT)).toHaveLength(2);
  });

  test("without a turn id the target and text form the identity", async () => {
    const env = childEnv();
    delete env.HARUYUKI_TURN_ID;
    const first = await run({ message: "same text" }, env);
    const again = await run({ message: "same text" }, { ...env });
    expect(first.status).toBe("success");
    expect(first.duplicate).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(await listAgentNotes(PARENT)).toHaveLength(1);

    // A different target with the same text is a different send.
    const sibling = await run(
      { message: "same text", agent_id: "agent-local-sibling" },
      { ...env },
    );
    expect(sibling.duplicate).toBe(false);
  });

  test("a conversation id cannot be smuggled into the text to fake a duplicate", async () => {
    const env = childEnv();
    delete env.HARUYUKI_TURN_ID;
    // Same target agent, so both sends share one queue file. A colon-joined
    // identity would hash these two to the same key and drop the second.
    const toAgent = await run(
      { message: "conv-abc:please review", agent_id: PARENT },
      env,
    );
    const toConversation = await run(
      {
        message: "please review",
        agent_id: PARENT,
        conversation_id: "conv-abc",
      },
      { ...env },
    );

    expect(toAgent.status).toBe("success");
    expect(toAgent.duplicate).toBe(false);
    expect(toConversation.status).toBe("success");
    expect(toConversation.duplicate).toBe(false);
    expect(toConversation.noteId).not.toBe(toAgent.noteId);
    expect(await listAgentNotes(PARENT)).toHaveLength(2);
  });
});

describe("the queue path", () => {
  test("is the recipient's notes/agent file under the harness home", async () => {
    await run({ message: "storage check" }, childEnv());
    expect(getAgentNotesPath(PARENT)).toBe(
      join(homeDir, "notes", "agent", `${PARENT}.jsonl`),
    );
    expect(await listAgentNotes(PARENT)).toHaveLength(1);
  });
});

describe("delivery states", () => {
  test("a refused delivery does not fall back to the notes queue", async () => {
    // A hidden conversation is read-only, and the notes queue is agent-scoped:
    // falling back would put the text into the target agent's next ordinary
    // thread, which is the write path the refusal exists to prevent.
    const result = await send_agent_message(
      { message: "into the hidden thread" },
      { env: childEnv(), deliver: async () => "refused" },
    );

    expect(result.status).toBe("error");
    expect(result.content).toContain("hidden conversation");
    expect(result.delivered).toBeUndefined();
    expect(await listAgentNotes(PARENT)).toEqual([]);
  });

  test("an in-process target is queued and no note is written", async () => {
    const seen: AgentMessageDelivery[] = [];
    const result = await send_agent_message(
      { message: "  the live target gets this  " },
      {
        env: childEnv(),
        deliver: async (message) => {
          seen.push(message);
          return "delivered";
        },
      },
    );

    expect(result.status).toBe("success");
    expect(result.delivered).toBe("queued");
    expect(result.noteId).toBeUndefined();
    expect(result.duplicate).toBeUndefined();
    expect(seen).toEqual([
      {
        agentId: PARENT,
        conversationId: PARENT_CONVERSATION,
        text: "the live target gets this",
        fromAgentId: SENDER,
        clientMessageId: expect.stringMatching(/^[0-9a-f]{40}$/),
      },
    ]);
    // The message must not arrive twice through the fallback queue.
    expect(await listAgentNotes(PARENT)).toEqual([]);
  });

  test("a retried send to a live target is not queued twice", async () => {
    // Channel A delivers immediately, so the notes queue's duplicate check
    // cannot help: the seam has to remember the send's own key. This goes
    // through the real seam (a registered deliverer), not the injected one.
    const seen: AgentMessageDelivery[] = [];
    setAgentMessageDeliverer((message) => {
      seen.push(message);
      return "delivered";
    });

    const first = await send_agent_message(
      { message: "only once" },
      { env: childEnv() },
    );
    const again = await send_agent_message(
      { message: "only once" },
      { env: childEnv() },
    );

    expect(first.status).toBe("success");
    expect(first.duplicate).toBeUndefined();
    expect(again.status).toBe("success");
    expect(again.delivered).toBe("queued");
    expect(again.duplicate).toBe(true);
    expect(again.content).toContain("already reached");
    // The listener saw the send once, so the target's next turn runs once.
    expect(seen).toHaveLength(1);
    expect(await listAgentNotes(PARENT)).toEqual([]);
  });

  test("an unavailable delivery falls back to the notes queue", async () => {
    const result = await send_agent_message(
      { message: "the idle target gets this" },
      { env: childEnv(), deliver: async () => "unavailable" },
    );

    expect(result.status).toBe("success");
    expect(result.delivered).toBe("notes");
    expect(result.noteId).toMatch(/^note-[0-9a-f]{8}$/);
    expect(result.content).toContain("start of its next turn");
    expect(await listAgentNotes(PARENT)).toHaveLength(1);
  });

  test("the forwarded marker comes from execution settings, not ambient env", async () => {
    // A fresh turn: the ambient marker left by an earlier process must not
    // refuse this send once the turn's own settings say hop 0.
    const settings = executionSettings({ agent_message_hop: 0 });
    const result = await runWithRuntimeContext(
      { agentId: SENDER, executionSettings: settings },
      () =>
        run(
          { message: "fresh turn" },
          childEnv({ HARUYUKI_AGENT_MESSAGE_HOP: "1" }),
        ),
    );
    expect(result.status).toBe("success");
    expect(result.delivered).toBe("notes");

    // And a forwarded turn is refused even with no ambient marker at all.
    const forwarded = await runWithRuntimeContext(
      {
        agentId: SENDER,
        executionSettings: executionSettings({ agent_message_hop: 1 }),
      },
      () => run({ message: "pass it on" }, childEnv()),
    );
    expect(forwarded.status).toBe("error");
    expect(forwarded.content).toContain(
      "a forwarded message cannot be forwarded again",
    );
    expect(await listAgentNotes(PARENT)).toHaveLength(1);
  });
});

describe("registration", () => {
  test("is a registered tool advertised by every non-empty preset", async () => {
    const [{ TOOL_DEFINITIONS }, { TOOLSET_CATALOG }] = await Promise.all([
      import("@/tools/tool-definitions"),
      import("@/tools/toolset-catalog"),
    ]);
    expect(Object.hasOwn(TOOL_DEFINITIONS, "SendAgentMessage")).toBe(true);
    for (const preset of ["letta", "default", "codex"] as const) {
      expect(TOOLSET_CATALOG[preset].tools).toContain("SendAgentMessage");
    }
    // `none` is the explicit "no built-in tools" preset.
    expect(TOOLSET_CATALOG.none.tools).not.toContain("SendAgentMessage");
  });
});
