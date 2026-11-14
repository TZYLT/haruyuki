/**
 * Agent notes — the queue one agent leaves for another (U-22, channel C).
 * `SendAgentMessage` writes here; the target's next turn consumes it and renders
 * the text as a reminder. Storage mechanics come from `agent/notes-store.ts`;
 * this module owns the caps, idempotency and record shape (duplicate first, so a retry still answers "queued").
 */
import { randomBytes } from "node:crypto";
import {
  appendNoteLine,
  notesPath,
  readNoteLines,
  rewriteNoteLines,
} from "@/agent/notes-store";
import { debugWarn } from "@/utils/debug";

/** Longest accepted message (after trimming), and how many one agent may queue. */
export const AGENT_NOTE_MAX_TEXT_CHARS = 2000;
export const AGENT_NOTE_MAX_QUEUE = 50;

export interface AgentNote {
  version: 1;
  id: string;
  fromAgentId: string;
  fromConversationId?: string;
  hop: number;
  text: string;
  clientMessageId: string;
  createdAt: number;
}

export interface AppendAgentNoteInput {
  toAgentId: string;
  fromAgentId: string;
  fromConversationId?: string;
  hop: number;
  text: string;
  clientMessageId: string;
  now?: number;
  id?: string;
}

export type AppendAgentNoteResult =
  | { ok: true; note: AgentNote; duplicate: boolean }
  | { ok: false; error: string };

/** `<harness home>/notes/agent/<agent>.jsonl`. */
export function getAgentNotesPath(agentId: string): string {
  return notesPath("agent", agentId);
}

export function createAgentNoteId(): string {
  return `note-${randomBytes(4).toString("hex")}`;
}

function fail(error: string): AppendAgentNoteResult {
  return { ok: false, error };
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** `null` means "corrupt, skip it" — one bad line must not lose the queue. */
function parseAgentNote(value: unknown): AgentNote | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const id = textOf(record.id);
  const fromAgentId = textOf(record.fromAgentId);
  const clientMessageId = textOf(record.clientMessageId);
  const text = textOf(record.text);
  if (!id || !fromAgentId || !clientMessageId || !text) return null;
  if (record.version !== 1) return null;
  if (typeof record.createdAt !== "number") return null;
  if (typeof record.hop !== "number") return null;
  const fromConversationId = textOf(record.fromConversationId);
  return {
    version: 1,
    id,
    fromAgentId,
    hop: record.hop,
    text,
    clientMessageId,
    createdAt: record.createdAt,
    ...(fromConversationId === undefined ? {} : { fromConversationId }),
  };
}

export async function listAgentNotes(agentId: string): Promise<AgentNote[]> {
  const path = getAgentNotesPath(agentId);
  return (await readNoteLines(path, parseAgentNote)).records;
}

export async function appendAgentNote(
  input: AppendAgentNoteInput,
): Promise<AppendAgentNoteResult> {
  if (!input.toAgentId?.trim())
    return fail('An agent note needs a "toAgentId".');
  if (!input.fromAgentId?.trim())
    return fail('An agent note needs a "fromAgentId".');
  if (!input.clientMessageId?.trim())
    return fail('An agent note needs a "clientMessageId".');
  const text = input.text.trim();
  if (text.length === 0) {
    const error = `A message needs 1–${AGENT_NOTE_MAX_TEXT_CHARS} characters of text; it was empty.`;
    return { ok: false, error };
  }
  if (text.length > AGENT_NOTE_MAX_TEXT_CHARS) {
    const error = `The message is ${text.length} characters; the limit is ${AGENT_NOTE_MAX_TEXT_CHARS}. Nothing was sent — shorten it or split it into several messages.`;
    return { ok: false, error };
  }
  const path = getAgentNotesPath(input.toAgentId);
  const { records } = await readNoteLines(path, parseAgentNote);
  const existing = records.find(
    (note) =>
      note.fromAgentId === input.fromAgentId &&
      note.clientMessageId === input.clientMessageId,
  );
  if (existing) return { ok: true, note: existing, duplicate: true };
  if (records.length >= AGENT_NOTE_MAX_QUEUE) {
    const error = `The pending-message queue is full (${AGENT_NOTE_MAX_QUEUE} messages), so nothing was added. Wait for the target's next turn to consume one.`;
    return { ok: false, error };
  }
  const fromConversationId = input.fromConversationId;
  const note: AgentNote = {
    version: 1,
    id: input.id ?? createAgentNoteId(),
    fromAgentId: input.fromAgentId,
    hop: input.hop,
    text,
    clientMessageId: input.clientMessageId,
    createdAt: input.now ?? Date.now(),
    ...(fromConversationId ? { fromConversationId } : {}),
  };
  const failure = await appendNoteLine(path, note).then(
    () => null,
    (error: unknown) => error,
  );
  if (failure !== null) {
    debugWarn("agent-notes", `could not append to ${path}: ${String(failure)}`);
    const error = `The message could not be queued: ${failure instanceof Error ? failure.message : String(failure)}`;
    return { ok: false, error };
  }
  return { ok: true, note, duplicate: false };
}

/**
 * Read the queue and clear it in one step (the consume point). Read failures are
 * not thrown; a failed clear keeps the notes on disk for the next turn.
 */
export async function consumeAgentNotes(agentId: string): Promise<AgentNote[]> {
  const path = getAgentNotesPath(agentId);
  const { records } = await readNoteLines(path, parseAgentNote);
  if (records.length === 0) return [];
  try {
    await rewriteNoteLines(path, []);
  } catch (error) {
    debugWarn("agent-notes", `could not clear ${path}: ${String(error)}`);
  }
  return records;
}
