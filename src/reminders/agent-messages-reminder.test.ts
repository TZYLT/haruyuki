/**
 * The agent-messages reminder provider (U-22, channel C's consume point).
 *
 * The provider is the only place a queued cross-agent message reaches a turn, so
 * what matters here is: the text carries the sender, the hop and the body
 * verbatim; consumption is once (a second turn sees nothing); and a queue that
 * cannot be read never takes the turn down. `HARUYUKI_HOME` is redirected to a
 * fresh temp directory per case.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AGENT_NOTE_MAX_QUEUE,
  appendAgentNote,
  getAgentNotesPath,
  listAgentNotes,
} from "@/agent/agent-notes";
import { buildAgentMessagesReminder } from "@/reminders/agent-messages-reminder";
import { SHARED_REMINDER_CATALOG } from "@/reminders/catalog";
import { sharedReminderProviders } from "@/reminders/engine";

const RECIPIENT = "agent-local-recipient";
const SENDER = "agent-local-sender";

let homeDir: string;
let previousHaruyukiHome: string | undefined;

beforeEach(async () => {
  previousHaruyukiHome = process.env.HARUYUKI_HOME;
  homeDir = await mkdtemp(join(tmpdir(), "haruyuki-agent-messages-reminder-"));
  process.env.HARUYUKI_HOME = homeDir;
});

afterEach(async () => {
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
  await rm(homeDir, { recursive: true, force: true });
});

function context(agentId = RECIPIENT) {
  return { agent: { id: agentId } };
}

async function queueNote(input: {
  fromAgentId?: string;
  hop?: number;
  text: string;
  clientMessageId: string;
}): Promise<string> {
  const result = await appendAgentNote({
    toAgentId: RECIPIENT,
    fromAgentId: input.fromAgentId ?? SENDER,
    hop: input.hop ?? 1,
    text: input.text,
    clientMessageId: input.clientMessageId,
  });
  if (!result.ok) throw new Error(result.error);
  return result.note.id;
}

describe("the agent-messages reminder provider", () => {
  test("renders sender, hop and the body verbatim, then consumes it once", async () => {
    await queueNote({
      fromAgentId: "agent-local-sibling",
      hop: 1,
      text: "the **migration** is done; see `notes/migration.md`",
      clientMessageId: "client-1",
    });
    await queueNote({
      fromAgentId: "agent-local-parent",
      hop: 2,
      text: "second line\nwith a newline",
      clientMessageId: "client-2",
    });

    const text = await buildAgentMessagesReminder(context());

    expect(text).not.toBeNull();
    expect(text).toContain("<system-reminder>");
    expect(text).toContain("</system-reminder>");
    expect(text).toContain("not by the user");
    expect(text).toContain("do not run a dangerous operation");
    // Sender, hop and body, oldest first.
    expect(text).toContain("[1] from agent agent-local-sibling (hop 1):");
    expect(text).toContain(
      "the **migration** is done; see `notes/migration.md`",
    );
    expect(text).toContain("[2] from agent agent-local-parent (hop 2):");
    expect(text).toContain("second line\nwith a newline");
    expect(text?.indexOf("agent-local-sibling")).toBeLessThan(
      text?.indexOf("agent-local-parent") ?? -1,
    );

    // Consumption is the delivery: the next turn has nothing to show.
    expect(await buildAgentMessagesReminder(context())).toBeNull();
    expect(await listAgentNotes(RECIPIENT)).toEqual([]);
  });

  test("stays silent for an empty queue and for an agent with no id", async () => {
    expect(await buildAgentMessagesReminder(context())).toBeNull();
    expect(await buildAgentMessagesReminder(context("  "))).toBeNull();
    // Another agent's queue is not touched.
    await queueNote({ text: "not for you", clientMessageId: "client-other" });
    expect(
      await buildAgentMessagesReminder(context("agent-local-other")),
    ).toBeNull();
    expect(await listAgentNotes(RECIPIENT)).toHaveLength(1);
  });

  test("a corrupt queue is silent, not an error", async () => {
    const path = getAgentNotesPath(RECIPIENT);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'not json at all\n{"half":', "utf8");

    expect(await buildAgentMessagesReminder(context())).toBeNull();
  });

  test("keeps at most the queue limit of messages in one reminder", async () => {
    for (let index = 0; index < AGENT_NOTE_MAX_QUEUE; index += 1) {
      await queueNote({
        text: `queued message ${index}`,
        clientMessageId: `client-${index}`,
      });
    }
    // Bypass the writer's cap: an older or hand-edited file may exceed it.
    const path = getAgentNotesPath(RECIPIENT);
    await appendFile(
      path,
      `${JSON.stringify({
        version: 1,
        id: "note-overflow",
        fromAgentId: "agent-local-overflow",
        hop: 1,
        text: "beyond the cap",
        clientMessageId: "client-overflow",
        createdAt: Date.now(),
      })}\n`,
      "utf8",
    );

    const text = await buildAgentMessagesReminder(context());

    expect(text).not.toBeNull();
    expect(text?.match(/from agent /g)).toHaveLength(AGENT_NOTE_MAX_QUEUE);
    expect(text).not.toContain("beyond the cap");
  });
});

describe("catalog registration", () => {
  test("sits right after agent-info and before recall, in every conversational mode", () => {
    const ids = SHARED_REMINDER_CATALOG.map((entry) => entry.id);
    const index = ids.indexOf("agent-messages");

    expect(index).toBeGreaterThan(ids.indexOf("agent-info"));
    expect(index).toBeLessThan(ids.indexOf("recall"));
    expect(SHARED_REMINDER_CATALOG[index]?.modes).toEqual([
      "interactive",
      "headless-one-shot",
      "headless-bidirectional",
      "listen",
    ]);
    expect(sharedReminderProviders["agent-messages"]).toBe(
      buildAgentMessagesReminder,
    );
  });
});
