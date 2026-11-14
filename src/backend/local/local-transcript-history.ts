/**
 * History reads for the local transcript: the full-history load, and the paged
 * tail walk the store uses to answer a newest-first listing or a deep message
 * lookup. Both exist to keep a long transcript out of memory.
 *
 * The full-history read streams messages.jsonl row by row and drops the image
 * payloads of messages the conversation no longer keeps in context, so an
 * image-heavy history does not pin every base64 body. The paged read starts at
 * the newest rows and grows its byte window only as far as the caller needs.
 * Neither writes: in-memory placeholders only, messages.jsonl is never touched.
 */
import { isRecord } from "@/utils/type-guards";
import type { LocalMessage } from "./local-message";
import {
  type LocalTranscriptMessageFormat,
  type LocalTranscriptRowsResult,
  localTranscriptTailMessages,
  readJsonlFileSuffix,
} from "./local-transcript";
import { forEachJsonlRow } from "./local-transcript-read";

export const LOCAL_OMITTED_IMAGE_PLACEHOLDER =
  "[image omitted: not in context]";

/**
 * Opening window of {@link pageLocalTranscriptTail}. It is the same first
 * window the bounded tail load opens with (64 KB), so a listing and a tail load
 * never disagree about how much of the file is enough.
 */
const LOCAL_HISTORY_TAIL_START_BYTES = 64 * 1024;

function isImagePart(part: unknown): boolean {
  return isRecord(part) && part.type === "image";
}

function omitImagesOutsideContext(
  message: unknown,
  inContextIds: ReadonlySet<string>,
): unknown {
  if (
    !isRecord(message) ||
    typeof message.id !== "string" ||
    inContextIds.has(message.id) ||
    !Array.isArray(message.content) ||
    !message.content.some(isImagePart)
  ) {
    return message;
  }
  return {
    ...message,
    content: message.content.map((part) =>
      isImagePart(part)
        ? { type: "text", text: LOCAL_OMITTED_IMAGE_PLACEHOLDER }
        : part,
    ),
  };
}

/**
 * Read every transcript row for a full-history load. An image of a message
 * outside `inContextMessageIds` is replaced with a short text placeholder as
 * its row is parsed, so a long image-heavy history does not pin every base64
 * payload in memory. In memory only: messages.jsonl is never rewritten.
 *
 * An empty id list means every message is in context, so nothing is omitted.
 * A damaged row throws, exactly as the whole-file reader this replaces did: on
 * this path a corrupt transcript is the caller's business, not something to
 * read around.
 */
export function readLocalTranscriptRowsForHistory(
  path: string,
  inContextMessageIds: readonly string[],
): unknown[] {
  const inContextIds = new Set(inContextMessageIds);
  const rows: unknown[] = [];
  forEachJsonlRow(path, (line) => {
    const row = JSON.parse(line) as unknown;
    if (inContextIds.size === 0) {
      rows.push(row);
    } else if (isRecord(row) && isRecord(row.message)) {
      const message = omitImagesOutsideContext(row.message, inContextIds);
      rows.push(message === row.message ? row : { ...row, message });
    } else {
      rows.push(omitImagesOutsideContext(row, inContextIds));
    }
  });
  return rows;
}

export type LocalTranscriptTailPage = {
  transcript: LocalTranscriptRowsResult;
  messages: LocalMessage[];
  /** Whether this window began at the file's first row. */
  reachedStart: boolean;
};

/**
 * Walk the transcript's tail windows, newest rows first, growing the window
 * (64 KB, then doubling) until `visit` accepts a page or the window reaches the
 * file start. Returns `visit`'s value, or `undefined` when the file ran out
 * first.
 *
 * The page is handed to `visit` rather than decided here because what counts as
 * "enough rows" differs per caller: a newest-first listing stops once it fills
 * a page, a message lookup stops at the row it wanted.
 */
export function pageLocalTranscriptTail<T>(
  input: {
    messagesPath: string;
    messageFormat: LocalTranscriptMessageFormat;
    activeMessageIds: readonly string[];
    storageDir: string;
    conversationDir: string;
  },
  visit: (
    page: LocalTranscriptTailPage,
  ) => { done: true; value: T } | { done: false },
): T | undefined {
  let maxBytes = LOCAL_HISTORY_TAIL_START_BYTES;
  for (;;) {
    const tail = readJsonlFileSuffix<unknown>(input.messagesPath, maxBytes);
    const { transcript, messages } = localTranscriptTailMessages(
      tail.items,
      input.messageFormat,
      input.activeMessageIds,
      input.storageDir,
      input.conversationDir,
    );
    const outcome = visit({
      transcript,
      messages,
      reachedStart: tail.reachedStart,
    });
    if (outcome.done) return outcome.value;
    if (tail.reachedStart) return undefined;
    maxBytes *= 2;
  }
}
