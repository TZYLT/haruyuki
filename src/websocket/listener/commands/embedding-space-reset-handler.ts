/**
 * `embedding_space_reset`: delete the stored vector space(s) one target names.
 *
 * The wire face of the TUI's `/recall embedding reset`. This module is a thin
 * protocol adapter over `EmbeddingCommandBackend.spaceReset`: it maps the
 * command onto the runtime target, then maps the structured outcome back to the
 * frozen response. The confirmation split lives here — without `confirm` the
 * backend is asked to preview, so no directory is touched — and the response
 * states an empty target instead of reporting a success that deleted nothing.
 *
 * Layer: `websocket/listener/commands/`. No filesystem or settings access.
 */

import type WebSocket from "ws";
import type { EmbeddingResetTarget } from "@/cli/commands/embedding-runtime-contract";
import type {
  EmbeddingSpaceResetCommand,
  EmbeddingSpaceResetResponseMessage,
} from "@/types/embedding-protocol";
import { getErrorMessage } from "@/utils/error";
import {
  createEmbeddingCommandBackend,
  type EmbeddingCommandBackend,
} from "./embedding-backend";
import {
  createEmbeddingSend,
  requireAgentId,
} from "./embedding-command-shared";
import type { SafeSocketSend } from "./types";

/** Map the wire target onto the runtime's typed target. */
function resetTargetOf(
  command: EmbeddingSpaceResetCommand,
): EmbeddingResetTarget {
  if (command.target === "all") return { kind: "all" };
  if (command.target === "model") {
    return { kind: "model", model: command.model ?? "" };
  }
  return { kind: "current" };
}

export async function handleEmbeddingSpaceResetCommand(
  command: EmbeddingSpaceResetCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
  backend: EmbeddingCommandBackend = createEmbeddingCommandBackend(),
): Promise<void> {
  const send = createEmbeddingSend(socket, safeSocketSend);
  try {
    const agentId = requireAgentId(command.runtime);
    const result = await backend.spaceReset(agentId, {
      target: resetTargetOf(command),
      apply: command.confirm === true,
    });
    if (!result.ok) {
      const response: EmbeddingSpaceResetResponseMessage = {
        type: "embedding_space_reset_response",
        request_id: command.request_id,
        success: false,
        matched: [],
        removed_spaces: 0,
        failed_spaces: 0,
        failed_space_ids: [],
        nothing_deleted: false,
        remaining_spaces: 0,
        current_space_exists: false,
        requires_rebuild: false,
        error: result.error,
      };
      send(response);
      return;
    }
    const outcome = result.value;
    const response: EmbeddingSpaceResetResponseMessage = {
      type: "embedding_space_reset_response",
      request_id: command.request_id,
      success: true,
      matched: outcome.matched.map((space) => ({
        space_id: space.spaceId,
        model: space.model,
      })),
      removed_spaces: outcome.removed.length,
      failed_spaces: outcome.failedSpaceIds.length,
      failed_space_ids: [...outcome.failedSpaceIds],
      nothing_deleted: outcome.matched.length === 0,
      remaining_spaces: outcome.remainingSpaces,
      current_space_exists: outcome.currentSpaceExists,
      requires_rebuild: outcome.requiresRebuild,
      ...(command.confirm === true
        ? {}
        : { requires_confirmation: true, preview: outcome.message }),
    };
    send(response);
  } catch (error) {
    const response: EmbeddingSpaceResetResponseMessage = {
      type: "embedding_space_reset_response",
      request_id: command.request_id,
      success: false,
      matched: [],
      removed_spaces: 0,
      failed_spaces: 0,
      failed_space_ids: [],
      nothing_deleted: false,
      remaining_spaces: 0,
      current_space_exists: false,
      requires_rebuild: false,
      error: getErrorMessage(error),
    };
    send(response);
  }
}
