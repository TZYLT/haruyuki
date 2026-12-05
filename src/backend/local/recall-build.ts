import { basename, join } from "node:path";
import { readJsonFile } from "./local-transcript";
import { readSourceSignature, rebuildConversationIndex } from "./recall-index";
import {
  conversationDirectories,
  conversationSearchRecord,
  type LocalConversationSearchRecord,
} from "./transcript-search";

/**
 * `build`: write the conversation recall sidecars.
 *
 * The lazy path (`ensureConversationIndex`) only ever covers *drift* — a sidecar
 * whose signature no longer matches its transcript. A conversation that has never
 * been indexed is out of scope for it by design, which is what makes the first
 * turn after an upgrade cheap and what leaves a fresh install with no index at all
 * (《26》§6.10). This is the other half: the explicit, whole-store pass behind
 * `/recall build` and `haruyuki recall build`.
 *
 * Every conversation is re-ingested, including ones whose sidecar is current.
 * "Refresh everything" is the honest meaning of a command a user runs when they
 * suspect the index, and a selective pass would leave in place the very sidecars
 * they distrust.
 */

export interface RecallBuildFailure {
  conversationKey: string;
  reason: string;
}

export interface RecallBuildResult {
  /** Conversations with a transcript, i.e. the ones worth indexing. */
  conversations: number;
  /** Sidecars written (or rewritten). */
  indexed: number;
  /** Index records written across those sidecars. */
  records: number;
  /** Conversations skipped because they have no transcript to index. */
  skipped: number;
  failures: RecallBuildFailure[];
  elapsedMs: number;
  /**
   * The wall-clock budget ran out before every directory in scope was visited.
   *
   * The counters above then describe the visited slice only: the build is not
   * rolled back, and a later call continues from whatever sidecars exist
   * (every conversation is re-ingested, so running it again is always safe).
   */
  timedOut: boolean;
}

export interface RecallBuildProgress {
  done: number;
  total: number;
  conversationKey: string;
}

export interface RecallBuildOptions {
  /**
   * Called after each conversation. The TUI prints a counter; a caller that does
   * not care simply omits it.
   */
  onProgress?: (progress: RecallBuildProgress) => void;
  /**
   * Conversations to index between event-loop yields.
   *
   * Re-ingesting the whole store is one long synchronous loop — a second or two
   * for a few dozen conversations, and it grows with the transcripts. Yielding
   * lets an interactive caller repaint instead of freezing; `0` disables it for
   * callers with nothing to repaint (tests, and a CLI that is about to exit).
   */
  yieldEvery?: number;
  /** Clock seam for the elapsed-time receipt and the budget. */
  now?: () => number;
  /**
   * Restrict the pass to one agent's conversations.
   *
   * Omitted means the whole store, which is what the TUI's `/recall build`
   * offers. A client asking about one agent must say so: the coverage counts a
   * caller reads back are scoped to the same slice, and a whole-store walk in
   * a shared store would otherwise report another agent's conversations.
   */
  agentId?: string;
  /**
   * Wall-clock budget for the whole pass, in milliseconds. `0` or omitted
   * means no budget.
   *
   * A budget is a *reporting* boundary, not a cancellation: the conversation
   * being indexed when time runs out finishes (indexing one directory is a
   * synchronous unit), the result is marked {@link RecallBuildResult.timedOut},
   * and nothing is rolled back.
   */
  timeoutMs?: number;
}

/** Let the event loop turn so an interactive caller can repaint. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

type DirectoryOutcome =
  | { kind: "skipped" }
  | { kind: "outside" }
  | { kind: "indexed"; records: number }
  | { kind: "failed"; reason: string };

/**
 * One conversation directory, with every failure contained to it.
 *
 * A `conversation.json` that exists but cannot be parsed is a *failure*, not a
 * skip: `skipped` means "there is no transcript here", and calling a damaged
 * record that would tell the user their conversation is unrecallable when the fix
 * is a repair, not patience.
 *
 * `outside` means the record belongs to another agent and a scoped build asked
 * for one agent only: it is not a skip (there may be a transcript), not a
 * failure, and not part of any count.
 */
function indexOneDirectory(
  conversationDir: string,
  conversationKey: string,
  agentId?: string,
): DirectoryOutcome {
  let conversation: LocalConversationSearchRecord | undefined;
  try {
    conversation = conversationSearchRecord(
      readJsonFile(join(conversationDir, "conversation.json")),
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "failed", reason: `conversation.json: ${detail}` };
  }
  if (!conversation) {
    return { kind: "skipped" };
  }
  if (agentId !== undefined && conversation.agent_id !== agentId) {
    return { kind: "outside" };
  }
  if (!readSourceSignature(conversationDir)) {
    // No transcript means there is nothing to recall from it; that is not a
    // failure and must not be counted as one.
    return { kind: "skipped" };
  }

  const rebuilt = rebuildConversationIndex({
    conversationDir,
    identity: {
      conversationKey,
      conversationId: conversation.id,
      agentId: conversation.agent_id,
    },
  });
  return "error" in rebuilt
    ? { kind: "failed", reason: rebuilt.error }
    : { kind: "indexed", records: rebuilt.sidecar.records.length };
}

export async function buildRecallCorpus(
  storageDir: string,
  options: RecallBuildOptions = {},
): Promise<RecallBuildResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const yieldEvery = Math.max(0, Math.trunc(options.yieldEvery ?? 0));
  const timeoutMs = Math.max(0, Math.trunc(options.timeoutMs ?? 0));
  const directories = conversationDirectories(storageDir);

  const result: RecallBuildResult = {
    conversations: 0,
    indexed: 0,
    records: 0,
    skipped: 0,
    failures: [],
    elapsedMs: 0,
    timedOut: false,
  };

  for (const [index, conversationDir] of directories.entries()) {
    if (timeoutMs > 0 && now() - startedAt >= timeoutMs) {
      result.timedOut = true;
      break;
    }
    const conversationKey = basename(conversationDir);
    const outcome = indexOneDirectory(
      conversationDir,
      conversationKey,
      options.agentId,
    );
    if (outcome.kind === "skipped") {
      result.skipped += 1;
    } else if (outcome.kind === "failed") {
      result.failures.push({ conversationKey, reason: outcome.reason });
    } else if (outcome.kind === "indexed") {
      result.conversations += 1;
      result.indexed += 1;
      result.records += outcome.records;
    }

    // Progress counts directories walked, not sidecars written: the caller draws a
    // counter over the whole store, and a skipped or failed directory is still a
    // directory it has finished with. The yield cadence follows the same number.
    const done = index + 1;
    options.onProgress?.({ done, total: directories.length, conversationKey });
    if (yieldEvery > 0 && done % yieldEvery === 0) {
      await yieldToEventLoop();
    }
  }

  result.elapsedMs = Math.max(0, now() - startedAt);
  return result;
}
