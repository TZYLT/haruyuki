import { createHash } from "node:crypto";

/**
 * Cross-conversation dedupe for recallable content (D23-O2 / U-29).
 *
 * A visible fork is a copy of a conversation, and its cloned messages keep the
 * parent's role, timestamp and text while getting a new message id. Recall keys
 * its units on `(conversation, message)`, so without this module the same
 * sentence is injected once per fork it appears in — the cloning is invisible to
 * the reader and only shows up as the same passage twice in the injected block.
 *
 * Two layers need the fix, because they see different corpora:
 *
 * 1. the corpus (`loadRecallCorpus`): records from every conversation in scope,
 *    deduped before scoring so one cloned sentence cannot distort document
 *    frequencies and take a second slot in the result;
 * 2. the fused candidate list (`fuseRecallCandidates`): the two arms read
 *    different corpora — the lexical index and the embedding index — and the
 *    embedding index still holds the parent's and the fork's copies as separate
 *    parent units, so fusion sees two fingerprints for one passage.
 *
 * Both layers share one key — `(role, timestamp, sha256(normalized text))` — and
 * one retention rule: the conversation running this turn keeps its copy, because
 * that is the conversation the reader is in; when the current conversation is not
 * among the hits the first copy encountered survives, which is the parent in the
 * ordinary parent-then-fork traversal. Output order is first-occurrence order, so
 * a dedupe never reorders what the caller built.
 *
 * Pure on purpose: no store, no settings, no I/O. The caller hands over plain
 * records and gets the same type back.
 */

/** The fields the corpus layer dedupes on. `RecallCorpusRecord` satisfies it. */
export type RecallDedupeRecordLike = {
  role?: string;
  timestamp?: string;
  /** The record's text in its normalized (tokenized) form. */
  normalizedText: string;
  /** The conversation the record belongs to, when the record knows it. */
  conversationId?: string;
};

/** The fields the candidate layer dedupes on. `RecallCandidate` satisfies it. */
export type RecallDedupeCandidateLike = {
  source?: string;
  role?: string;
  timestamp?: string;
  text: string;
  conversationId?: string;
  conversationKey?: string;
};

/** What the key is built from; shared by both layers so they stay comparable. */
export type RecallDedupeKeyInput = {
  role?: string;
  timestamp?: string;
  text: string;
};

/**
 * The canonical form the hash is taken over.
 *
 * Compatibility-normalizes (NFKC) and collapses whitespace, because a clone can
 * be re-serialized with different spacing without changing what the user read.
 * It deliberately does **not** lowercase: case is content in code and paths, and
 * "Foo" versus "foo" is two messages, not one duplicated one.
 */
export function normalizeRecallDedupeText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

/**
 * The content key: `role`, `timestamp`, sha256 of the normalized text.
 *
 * The timestamp is what keeps a user repeating the same sentence at two
 * different moments from collapsing into one entry: a clone is an exact copy, a
 * repetition is not. A missing role or timestamp keys as the empty string, which
 * is the same choice the candidate type makes elsewhere.
 *
 * NUL separators because they cannot occur in a key component, so no
 * `role`/`timestamp` combination can forge another's key.
 */
export function recallDedupeContentKey(input: RecallDedupeKeyInput): string {
  const hash = createHash("sha256")
    .update(normalizeRecallDedupeText(input.text), "utf8")
    .digest("hex");
  return `${input.role ?? ""}\u0000${input.timestamp ?? ""}\u0000${hash}`;
}

type RecallDedupeEntry<T> = {
  item: T;
  index: number;
  /** The conversation this item belongs to; `""` when it does not say. */
  identity: string;
};

/**
 * The shared algorithm: group by content key, keep one conversation's copies.
 *
 * Two things it deliberately does not do:
 *
 * - It does not merge *within* a conversation. Two records from the same
 *   conversation that share a key are a repetition (or the same message ingested
 *   twice), and collapsing them would hide a real transcript row. Only a copy
 *   from a *different* conversation is dropped, which is exactly the clone case.
 * - It does not sort. `kept` is indexed by input position, so the surviving
 *   items come back in the order the caller produced them.
 *
 * `keyOf` returning `undefined` marks an item as exempt (memory candidates),
 * which is kept in place and never joins a group.
 */
function dedupeByContentKey<T>(
  items: readonly T[],
  keyOf: (item: T) => string | undefined,
  identityOf: (item: T) => string,
  currentConversationId: string | undefined,
): T[] {
  const kept = new Array<boolean>(items.length).fill(true);
  const groups = new Map<string, RecallDedupeEntry<T>[]>();

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) continue;
    const key = keyOf(item);
    if (key === undefined) continue;
    const entry: RecallDedupeEntry<T> = {
      item,
      index,
      identity: identityOf(item),
    };
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [entry]);
    } else {
      group.push(entry);
    }
  }

  const current =
    currentConversationId === undefined || currentConversationId === ""
      ? undefined
      : currentConversationId;

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const identities = new Set(group.map((entry) => entry.identity));
    // Same conversation: a repetition, not a cross-conversation clone.
    if (identities.size < 2) continue;
    // The current conversation wins when it is in the group; otherwise the
    // first copy encountered does, which is the parent for a parent-then-fork
    // corpus walk.
    const winner =
      (current === undefined
        ? undefined
        : group.find((entry) => entry.identity === current)) ?? group[0];
    if (winner === undefined) continue;
    for (const entry of group) {
      if (entry.identity !== winner.identity) kept[entry.index] = false;
    }
  }

  return items.filter((_item, index) => kept[index] === true);
}

/**
 * Dedupes corpus records from different conversations that share a content key.
 *
 * Used by `loadRecallCorpus` before scoring, so a parent and its forks contribute
 * one record to the corpus rather than one each.
 */
export function dedupeRecallRecords<T extends RecallDedupeRecordLike>(
  records: readonly T[],
  currentConversationId?: string,
): T[] {
  return dedupeByContentKey(
    records,
    (record) =>
      recallDedupeContentKey({
        ...(record.role === undefined ? {} : { role: record.role }),
        ...(record.timestamp === undefined
          ? {}
          : { timestamp: record.timestamp }),
        text: record.normalizedText,
      }),
    (record) => record.conversationId ?? "",
    currentConversationId,
  );
}

/**
 * Dedupes transcript candidates from different conversations that share a
 * content key. Memory candidates are exempt: a memory document has no
 * conversation and its excerpts are supposed to repeat across files.
 *
 * Applies after the arms are merged, so a parent copy from one arm and a fork
 * copy from the other collapse even though their fingerprints differ.
 */
export function dedupeRecallCandidates<T extends RecallDedupeCandidateLike>(
  candidates: readonly T[],
  currentConversationId?: string,
): T[] {
  return dedupeByContentKey(
    candidates,
    (candidate) =>
      candidate.source !== undefined && candidate.source !== "transcript"
        ? undefined
        : recallDedupeContentKey({
            ...(candidate.role === undefined ? {} : { role: candidate.role }),
            ...(candidate.timestamp === undefined
              ? {}
              : { timestamp: candidate.timestamp }),
            text: candidate.text,
          }),
    (candidate) => candidate.conversationId ?? candidate.conversationKey ?? "",
    currentConversationId,
  );
}
