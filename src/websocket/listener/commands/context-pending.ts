import type WebSocket from "ws";
import { getBackend } from "@/backend";
import type { ContextPendingReport } from "@/backend/local/prefix-freeze";
import {
  CONTEXT_PENDING_FULL_DIFF_MAX_BYTES,
  CONTEXT_PENDING_TRUNCATION_MARKER,
  type ContextPendingCommand,
  type ContextPendingMemoryWire,
  type ContextPendingResponseMessage,
  type ContextPendingWire,
  type ContextPendingWireModel,
} from "@/types/context-pending-protocol";
import { getErrorMessage } from "@/utils/error";
import { isContextPendingCommand } from "@/websocket/listener/context-pending-protocol-inbound";
import type { RunDetachedListenerTask, SafeSocketSend } from "./types";

/**
 * `context_pending` handler (M1, B-04a).
 *
 * P-02 exposes the report `/context-pending` prints: which prefix changes are
 * registered but not applied. Three rules shape it:
 *
 * 1. **Read-only, and it says so by not creating.** `getContextPending` is the
 *    only backend call, behind a non-creating existence gate: an unknown
 *    conversation answers `not_found` and the storage tree keeps exactly the
 *    directories it had (§7.3, R3).
 * 2. **Snake_case, explicitly projected.** The backend returns a camelCase
 *    in-process report; {@link toContextPendingWire} names every field, so this
 *    module decides what reaches the wire rather than the serializer (§7.4).
 * 3. **"Unknown" is never "clean".** A missing report, a backend that cannot
 *    answer, or an unreadable memory repo are all `success: false` / a
 *    `reachable: false` flag — never a report that reads as "nothing pending".
 */
export type ContextPendingProtocolCommandContext = {
  socket: WebSocket;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
};

/**
 * What a backend without the prefix freeze answers. The command exists
 * everywhere (additive rule, §4.1), but only the local backend has a frozen
 * prefix to compare against.
 */
export const CONTEXT_PENDING_LOCAL_BACKEND_REQUIRED_TEXT =
  "not_supported: context_pending requires the local backend";

/** The gate's answer for a conversation this backend does not hold. */
export function contextPendingNotFoundText(conversationId: string): string {
  return `not_found: conversation ${conversationId} not found`;
}

/**
 * The backend could not resolve the conversation for the requested agent.
 *
 * The existence gate can only prove the id; the read still has to resolve it
 * from that agent's store. When the store answers "not found" the client gets
 * this stable fact instead of the backend's free-form wording, which a client
 * cannot classify — and which also covers the race where the gate listed an id
 * that disappeared before the read.
 */
export const CONTEXT_PENDING_SCOPE_NOT_FOUND_TEXT =
  "not_found: no conversation for that agent in this backend";

/**
 * The existence gate could not answer within its page.
 *
 * `summary_search` is a substring match over ids and summaries, returned
 * newest-first, so a full page does not prove absence (an old id is contained
 * in every newer id built on its prefix). The page is large enough for
 * realistic stores; if it is still full the answer is "unknown", which is a
 * different fact from `not_found` and gets its own text.
 */
export const CONTEXT_PENDING_CONVERSATION_UNVERIFIED_TEXT =
  "not_available: the conversation could not be verified, so no pending report was produced";

/**
 * Upper bound on the existence gate's listing. The store scans every
 * conversation either way, so a larger page costs no extra I/O.
 */
export const CONTEXT_PENDING_CONVERSATION_LOOKUP_LIMIT = 1000;

/**
 * The slice of the local backend this handler needs. Duck-typed rather than
 * `instanceof LocalBackend` so a test double can answer without the whole
 * backend, and so a non-local backend falls out as `not_supported`.
 */
interface ContextPendingCapable {
  getContextPending(
    conversationId: string,
    agentId: string,
    options?: { full?: boolean },
  ): Promise<ContextPendingReport>;
}

function isContextPendingCapable(
  backend: unknown,
): backend is ContextPendingCapable {
  return (
    typeof backend === "object" &&
    backend !== null &&
    typeof (backend as { getContextPending?: unknown }).getContextPending ===
      "function"
  );
}

type ContextPendingSend = (payload: unknown) => boolean;

export function handleContextPendingProtocolCommand(
  parsed: unknown,
  context: ContextPendingProtocolCommandContext,
): boolean {
  if (!isContextPendingCommand(parsed)) return false;
  const { socket, safeSocketSend, runDetachedListenerTask } = context;
  const command = parsed;
  runDetachedListenerTask("context_pending_protocol_command", async () => {
    const send: ContextPendingSend = (payload) =>
      safeSocketSend(
        socket,
        payload,
        "listener_context_pending_send_failed",
        "listener_context_pending_protocol",
      );
    await respondContextPending(command, send);
  });
  return true;
}

async function respondContextPending(
  command: ContextPendingCommand,
  send: ContextPendingSend,
): Promise<void> {
  const requestId = command.request_id;
  const fail = (error: string): void => {
    send({
      type: "context_pending_response",
      request_id: requestId,
      success: false,
      report: null,
      error,
    } satisfies ContextPendingResponseMessage);
  };

  try {
    // A backend that cannot be constructed must still answer: a detached task
    // that throws sends no frame, and the client would only see a timeout.
    const backend = getBackend();
    if (!isContextPendingCapable(backend)) {
      fail(CONTEXT_PENDING_LOCAL_BACKEND_REQUIRED_TEXT);
      return;
    }
    // The gate runs before the read: `getContextPending` retrieves the
    // conversation, and the local backend's retrieve is a CREATE for an unknown
    // id. Listing is the only existence check here that never writes.
    const existence = await conversationExists(command.conversation_id);
    if (existence.status === "missing") {
      fail(contextPendingNotFoundText(command.conversation_id));
      return;
    }
    if (existence.status === "unverified") {
      fail(CONTEXT_PENDING_CONVERSATION_UNVERIFIED_TEXT);
      return;
    }
    // The report mixes two repositories: the frozen snapshot belongs to the
    // conversation, the memory delta to `agent_id`. A pair that names two
    // different owners would report one agent's memory as another
    // conversation's pending state — refuse it as not-found.
    if (
      existence.ownerAgentId !== undefined &&
      existence.ownerAgentId !== command.agent_id
    ) {
      fail(CONTEXT_PENDING_SCOPE_NOT_FOUND_TEXT);
      return;
    }
    const report = await backend.getContextPending(
      command.conversation_id,
      command.agent_id,
      command.full === true ? { full: true } : {},
    );
    if (!report) {
      // Never dress a missing report up as "no pending changes".
      fail(
        `context_pending produced no report for conversation ${command.conversation_id}`,
      );
      return;
    }
    send({
      type: "context_pending_response",
      request_id: requestId,
      success: true,
      report: toContextPendingWire(report),
    } satisfies ContextPendingResponseMessage);
  } catch (error) {
    // A definitive store-level not-found is a refusal the gate also sends:
    // keep it stable instead of forwarding backend wording to the wire.
    if (error instanceof Error && error.name === "LocalBackendNotFoundError") {
      fail(CONTEXT_PENDING_SCOPE_NOT_FOUND_TEXT);
      return;
    }
    fail(getErrorMessage(error));
  }
}

/**
 * Non-creating existence check.
 *
 * `"default"` is the implicit conversation: the local backend never lists it and
 * creates it on demand, so it always "exists" for a read (the same carve-out
 * `hidden-conversation-guard.ts` makes). Everything else must appear in a real
 * listing — `include_hidden` because a hidden conversation is readable, and
 * `summary_search` because it narrows the page; the exact id equality is what
 * makes the answer exact.
 *
 * Three outcomes, not a boolean: `missing` (the id is unknown) and `unverified`
 * (the page was full, or the listing failed) are different facts, and only the
 * first may be reported as `not_found`. A found row also carries its owner so
 * the caller can refuse a conversation/agent pair that names two agents.
 */
async function conversationExists(
  conversationId: string,
): Promise<
  | { status: "found"; ownerAgentId: string | undefined }
  | { status: "missing" }
  | { status: "unverified" }
> {
  if (conversationId === "default") {
    // The implicit conversation is keyed by the requesting agent itself.
    return { status: "found", ownerAgentId: undefined };
  }
  let page: unknown;
  try {
    page = await getBackend().listConversations({
      summary_search: conversationId,
      include_hidden: true,
      limit: CONTEXT_PENDING_CONVERSATION_LOOKUP_LIMIT,
    });
  } catch {
    return { status: "unverified" };
  }
  const rows = pageItems<{
    id?: unknown;
    agent_id?: unknown;
    execution_agent_id?: unknown;
  }>(page);
  const row = rows.find((candidate) => candidate.id === conversationId);
  if (row) {
    // An agent-free row has no owner (`agent_id: null`) but does carry the
    // execution agent its scope resolves to. Either one is a positive answer;
    // when both are absent the row is unverified and the caller keeps the old
    // permissive branch.
    const owner =
      typeof row.agent_id === "string" && row.agent_id.length > 0
        ? row.agent_id
        : typeof row.execution_agent_id === "string" &&
            row.execution_agent_id.length > 0
          ? row.execution_agent_id
          : undefined;
    return { status: "found", ownerAgentId: owner };
  }
  // A full page cannot distinguish "absent" from "beyond this page".
  return rows.length >= CONTEXT_PENDING_CONVERSATION_LOOKUP_LIMIT
    ? { status: "unverified" }
    : { status: "missing" };
}

/** Unwrap the SDK's page envelope the way `agents-conversations.ts` does. */
function pageItems<T>(page: unknown): T[] {
  if (Array.isArray(page)) return page as T[];
  if (page && typeof page === "object") {
    const candidate = page as {
      getPaginatedItems?: () => T[];
      items?: T[];
    };
    if (typeof candidate.getPaginatedItems === "function") {
      return candidate.getPaginatedItems();
    }
    if (Array.isArray(candidate.items)) return candidate.items;
  }
  return [];
}

/**
 * Project the in-process report onto the wire.
 *
 * Exported for the tests and for the P-03 reuse of {@link ContextPendingWireModel};
 * `maxFullDiffBytes` is a parameter only so a test can prove the cut without
 * building a 256 KiB fixture.
 */
export function toContextPendingWire(
  report: ContextPendingReport,
  maxFullDiffBytes: number = CONTEXT_PENDING_FULL_DIFF_MAX_BYTES,
): ContextPendingWire {
  return {
    has_snapshot: report.hasSnapshot,
    memory: toMemoryWire(report, maxFullDiffBytes),
    system_changed: report.systemChanged,
    skills_changed: report.skillsChanged,
    tools: {
      ...(report.tools.applied !== undefined
        ? { applied: report.tools.applied }
        : {}),
      ...(report.tools.observed !== undefined
        ? { observed: report.tools.observed }
        : {}),
      added: [...report.tools.added],
      removed: [...report.tools.removed],
      changed: report.tools.changed,
    },
    model: toModelWire(report.model),
    model_settings_changed: report.modelSettingsChanged,
    dirty: report.dirty,
    has_pending: report.hasPending,
  };
}

function toModelWire(
  model: ContextPendingReport["model"],
): ContextPendingWireModel {
  return {
    ...(model.applied !== undefined ? { applied: model.applied } : {}),
    ...(model.live !== undefined ? { live: model.live } : {}),
    changed: model.changed,
  };
}

function toMemoryWire(
  report: ContextPendingReport,
  maxFullDiffBytes: number,
): ContextPendingMemoryWire {
  const memory = report.memory;
  const wire: ContextPendingMemoryWire = {
    ...(memory.appliedRevision !== undefined
      ? { applied_revision: memory.appliedRevision }
      : {}),
    ...(memory.committedRevision !== undefined
      ? { committed_revision: memory.committedRevision }
      : {}),
    ...(memory.reachable !== undefined ? { reachable: memory.reachable } : {}),
    unapplied_commits: [...memory.unappliedCommits],
    diff_stat: memory.diffStat,
  };
  if (memory.fullDiff === undefined) return wire;
  const cut = cutUtf8(
    memory.fullDiff,
    Math.max(
      0,
      maxFullDiffBytes -
        Buffer.byteLength(CONTEXT_PENDING_TRUNCATION_MARKER, "utf8"),
    ),
  );
  return {
    ...wire,
    full_diff: cut.truncated
      ? `${cut.text}${CONTEXT_PENDING_TRUNCATION_MARKER}`
      : memory.fullDiff,
    ...(cut.truncated
      ? {
          full_diff_truncated: true,
          full_diff_bytes: Buffer.byteLength(memory.fullDiff, "utf8"),
        }
      : {}),
  };
}

/** Largest prefix of `text` that fits `maxBytes` UTF-8 bytes, never mid-character. */
function cutUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  // A lone high surrogate would render as U+FFFD; drop the split pair.
  const last = low > 0 ? text.charCodeAt(low - 1) : 0;
  const end = last >= 0xd800 && last <= 0xdbff ? low - 1 : low;
  return { text: text.slice(0, end), truncated: true };
}
