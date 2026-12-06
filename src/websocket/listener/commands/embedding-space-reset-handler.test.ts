/**
 * `embedding_space_reset` handler: command-to-wire mapping only.
 *
 * The backend is built with one override (`createEmbeddingCommandBackend`), so
 * each case pins the response the handler derives from the structured outcome:
 * the preview split, the removed/failed/resulting-state facts, an empty target
 * that is stated rather than reported as a success, and the failure defaults.
 */
import { describe, expect, test } from "bun:test";
import type WebSocket from "ws";
import type { EmbeddingSpaceResetCommand } from "@/types/embedding-protocol";
import type { AgentRuntimeScope } from "@/types/runtime-scope";
import {
  createEmbeddingCommandBackend,
  type EmbeddingCommandBackend,
} from "./embedding-backend";
import { handleEmbeddingSpaceResetCommand } from "./embedding-space-reset-handler";
import type { SafeSocketSend } from "./types";

const RUNTIME: AgentRuntimeScope = {
  agent_id: "agent-embedding-protocol",
  conversation_id: "conv-embedding-protocol",
};

function command(
  target: "current" | "model" | "all" = "all",
  extra: { model?: string; confirm?: boolean } = {},
): EmbeddingSpaceResetCommand {
  return {
    type: "embedding_space_reset",
    request_id: "r-reset",
    runtime: RUNTIME,
    target,
    ...(extra.model === undefined ? {} : { model: extra.model }),
    ...(extra.confirm === undefined ? {} : { confirm: extra.confirm }),
  };
}

function harness(): {
  sent: unknown[];
  socket: WebSocket;
  send: SafeSocketSend;
} {
  const sent: unknown[] = [];
  return {
    sent,
    socket: {} as WebSocket,
    send: (_socket, payload) => {
      sent.push(payload);
      return true;
    },
  };
}

function lastSent(sent: unknown[]): Record<string, unknown> {
  const payload = sent.at(-1);
  if (payload === undefined) throw new Error("nothing was sent");
  return payload as Record<string, unknown>;
}

describe("spaceReset handler", () => {
  test("previews without confirm and forwards the typed target", async () => {
    const seen: Array<{ kind: string; model?: string; apply: boolean }> = [];
    const backend: EmbeddingCommandBackend = createEmbeddingCommandBackend({
      spaceReset: async (_agentId, request) => {
        seen.push({
          kind: request.target.kind,
          ...(request.target.kind === "model"
            ? { model: request.target.model }
            : {}),
          apply: request.apply,
        });
        return {
          ok: true,
          value: {
            matched: [{ spaceId: "space-1", model: "bge-m3" }],
            removed: [],
            failedSpaceIds: [],
            remainingSpaces: 1,
            currentSpaceExists: true,
            requiresRebuild: false,
            message: "Would delete 1 vector space.",
          },
        };
      },
    });
    const { sent, socket, send } = harness();
    await handleEmbeddingSpaceResetCommand(
      command("model", { model: "bge-m3" }),
      socket,
      send,
      backend,
    );
    expect(seen).toEqual([{ kind: "model", model: "bge-m3", apply: false }]);
    expect(lastSent(sent)).toEqual({
      type: "embedding_space_reset_response",
      request_id: "r-reset",
      success: true,
      matched: [{ space_id: "space-1", model: "bge-m3" }],
      removed_spaces: 0,
      failed_spaces: 0,
      failed_space_ids: [],
      nothing_deleted: false,
      remaining_spaces: 1,
      current_space_exists: true,
      requires_rebuild: false,
      requires_confirmation: true,
      preview: "Would delete 1 vector space.",
    });
  });

  test("maps removed, failed and resulting-state facts", async () => {
    const backend: EmbeddingCommandBackend = createEmbeddingCommandBackend({
      spaceReset: async () => ({
        ok: true,
        value: {
          matched: [
            { spaceId: "space-a", model: "bge-m3" },
            { spaceId: "space-b", model: null },
          ],
          removed: [{ spaceId: "space-a", model: "bge-m3" }],
          failedSpaceIds: ["space-b"],
          remainingSpaces: 2,
          currentSpaceExists: false,
          requiresRebuild: true,
          message: "",
        },
      }),
    });
    const { sent, socket, send } = harness();
    await handleEmbeddingSpaceResetCommand(
      command("all", { confirm: true }),
      socket,
      send,
      backend,
    );
    expect(lastSent(sent)).toEqual({
      type: "embedding_space_reset_response",
      request_id: "r-reset",
      success: true,
      matched: [
        { space_id: "space-a", model: "bge-m3" },
        { space_id: "space-b", model: null },
      ],
      removed_spaces: 1,
      failed_spaces: 1,
      failed_space_ids: ["space-b"],
      nothing_deleted: false,
      remaining_spaces: 2,
      current_space_exists: false,
      requires_rebuild: true,
    });
  });

  test("states an empty target instead of a delete of nothing", async () => {
    const backend: EmbeddingCommandBackend = createEmbeddingCommandBackend({
      spaceReset: async () => ({
        ok: true,
        value: {
          matched: [],
          removed: [],
          failedSpaceIds: [],
          remainingSpaces: 0,
          currentSpaceExists: false,
          requiresRebuild: false,
          message: "No matching vector space found; nothing was deleted.",
        },
      }),
    });
    const { sent, socket, send } = harness();
    await handleEmbeddingSpaceResetCommand(
      command("current", { confirm: true }),
      socket,
      send,
      backend,
    );
    expect(lastSent(sent)).toMatchObject({
      type: "embedding_space_reset_response",
      success: true,
      matched: [],
      removed_spaces: 0,
      failed_spaces: 0,
      nothing_deleted: true,
      remaining_spaces: 0,
    });
  });

  test("reports a declined backend with the response defaults", async () => {
    const backend: EmbeddingCommandBackend = createEmbeddingCommandBackend({
      spaceReset: async () => ({ ok: false, error: "declined" }),
    });
    const { sent, socket, send } = harness();
    await handleEmbeddingSpaceResetCommand(
      command("all", { confirm: true }),
      socket,
      send,
      backend,
    );
    expect(lastSent(sent)).toEqual({
      type: "embedding_space_reset_response",
      request_id: "r-reset",
      success: false,
      matched: [],
      removed_spaces: 0,
      failed_spaces: 0,
      failed_space_ids: [],
      nothing_deleted: false,
      remaining_spaces: 0,
      current_space_exists: false,
      requires_rebuild: false,
      error: "declined",
    });
  });

  test("a thrown backend error becomes the response error", async () => {
    const backend: EmbeddingCommandBackend = createEmbeddingCommandBackend({
      spaceReset: async () => {
        throw new Error("recall root is unreadable");
      },
    });
    const { sent, socket, send } = harness();
    await handleEmbeddingSpaceResetCommand(
      command("all", { confirm: true }),
      socket,
      send,
      backend,
    );
    expect(lastSent(sent)).toMatchObject({
      type: "embedding_space_reset_response",
      success: false,
      error: "recall root is unreadable",
    });
  });
});
