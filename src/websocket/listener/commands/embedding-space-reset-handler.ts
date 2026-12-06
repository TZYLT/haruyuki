/**
 * `embedding_space_reset`: delete the stored vector space(s) one target names.
 *
 * The wire face of the TUI's `/recall embedding reset`. This module is a thin
 * protocol adapter over `EmbeddingCommandBackend.spaceReset`: it maps the
 * command onto the runtime target, then maps the structured outcome back to the
 * frozen response. The confirmation split lives here — without `confirm` the
 * backend is asked to preview, so no directory is touched — and the response
 * states an empty target instead of reporting a success that deleted nothing.
 * A confirm is bound to the preview it answers: it must carry the preview's
 * space ids, and a target that resolves to a different set at delete time is
 * refused with nothing deleted and both sets reported, so a delete can never
 * touch a space no preview showed.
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

/** Code for a confirm whose target no longer matches the set it previewed. */
export const SPACE_RESET_TARGET_CHANGED =
  "embedding_space_reset_target_changed";
/** Code for a destructive call that did not carry the preview's space ids. */
export const SPACE_RESET_EXPECTED_SPACES_REQUIRED =
  "embedding_space_reset_expected_spaces_required";

/** The response for a call that changed nothing and states why. */
function failedResponse(
  requestId: string,
  error: string,
): EmbeddingSpaceResetResponseMessage {
  return {
    type: "embedding_space_reset_response",
    request_id: requestId,
    success: false,
    matched: [],
    removed_spaces: 0,
    failed_spaces: 0,
    failed_space_ids: [],
    nothing_deleted: false,
    remaining_spaces: 0,
    current_space_exists: false,
    requires_rebuild: false,
    error,
  };
}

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
  const confirmed = command.confirm === true;
  try {
    const agentId = requireAgentId(command.runtime);
    // The destructive call only runs when it names the preview it answers. The
    // inbound guard rejects this frame too; this keeps a caller that reaches the
    // handler directly from deleting an unconfirmed set.
    if (confirmed && command.expected_spaces === undefined) {
      send(
        failedResponse(
          command.request_id,
          SPACE_RESET_EXPECTED_SPACES_REQUIRED,
        ),
      );
      return;
    }
    const result = await backend.spaceReset(agentId, {
      target: resetTargetOf(command),
      apply: confirmed,
      ...(confirmed && command.expected_spaces !== undefined
        ? { expectedSpaceIds: command.expected_spaces }
        : {}),
    });
    if (!result.ok) {
      send(failedResponse(command.request_id, result.error));
      return;
    }
    const outcome = result.value;
    if (outcome.targetChanged === true) {
      // Nothing was deleted: the target addresses a different set than the one
      // the preview confirmed. Both id sets are stated so the client can ask
      // for a new preview instead of guessing what changed.
      const refused: EmbeddingSpaceResetResponseMessage = {
        type: "embedding_space_reset_response",
        request_id: command.request_id,
        success: false,
        matched: outcome.matched.map((space) => ({
          space_id: space.spaceId,
          model: space.model,
        })),
        removed_spaces: 0,
        failed_spaces: 0,
        failed_space_ids: [],
        nothing_deleted: false,
        remaining_spaces: outcome.remainingSpaces,
        current_space_exists: outcome.currentSpaceExists,
        requires_rebuild: false,
        expected_spaces: [...(outcome.expectedSpaceIds ?? [])],
        current_spaces: [...(outcome.currentSpaceIds ?? [])],
        error: SPACE_RESET_TARGET_CHANGED,
      };
      send(refused);
      return;
    }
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
      ...(confirmed
        ? {}
        : { requires_confirmation: true, preview: outcome.message }),
    };
    send(response);
  } catch (error) {
    send(failedResponse(command.request_id, getErrorMessage(error)));
  }
}
