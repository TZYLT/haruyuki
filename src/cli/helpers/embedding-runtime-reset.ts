/**
 * Deleting stored vector spaces for `/recall embedding reset` (feature 48,
 * rework A2).
 *
 * The command offers three targets — the current model's space, one model's
 * space, or every space for this agent — and all three share one rule: **only a
 * directory that is provably `<recall root>/<agentId>/<spaceId>` is ever
 * touched**. A reset is irreversible, so the path check runs before anything is
 * read or deleted, and a target that does not exist reports "nothing was
 * deleted" instead of a deletion it never made.
 *
 * The delete order is the one `embedding-lifecycle.ts` already argues for:
 * invalidate every unit's `current.json` first (readers then degrade to lexical
 * recall), then remove the unit indexes, then the now-empty space directory. A
 * partial failure is reported and the next reset finishes the cleanup.
 *
 * Two faces share one implementation: {@link resetEmbeddingSpaces} returns the
 * formatted receipt the TUI prints, and {@link resetEmbeddingSpacesWithReceipt}
 * returns the same facts structured for the app-server wire. A caller that only
 * wants a preview (`apply: false`) resolves the target and deletes nothing; a
 * deleting caller can pass the ids its preview showed, and a target whose space
 * set changed since then is refused before anything is removed.
 *
 * Layer: `cli/helpers/`. Imports `backend/local/` and the command contract.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import {
  EMBEDDING_INDEX_FILE_NAMES,
  EMBEDDING_MEMORY_DIR_NAME,
  embeddingGenerationDir,
  readEmbeddingIndexPointer,
} from "@/backend/local/embedding-format";
import { removeEmbeddingUnitIndex } from "@/backend/local/embedding-lifecycle";
import {
  listEmbeddingSpaceDirs,
  resolveEmbeddingSpace,
} from "@/backend/local/embedding-space";
import { listEmbeddingSpaceUnitKeys } from "@/backend/local/embedding-space-units";
import type {
  EmbeddingResetOutcome,
  EmbeddingResetSpaceFact,
  EmbeddingResetTarget,
  EmbeddingRuntimeScope,
} from "@/cli/commands/embedding-runtime-contract";
import type { ResolvedEmbeddingSettings } from "@/recall-settings";

/** Same segment rule A4's host, A3's runner and B2's writer apply. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Input for {@link resetEmbeddingSpaces}. */
export interface ResetEmbeddingSpacesInput {
  readonly scope: EmbeddingRuntimeScope;
  readonly target: EmbeddingResetTarget;
  /** Settings the "current" space is resolved from. */
  readonly settings: ResolvedEmbeddingSettings;
  /** Recall-vectors root; defaults to the call-time resolver at the caller. */
  readonly root: string;
}

/** How one reset runs. */
export interface ResetEmbeddingSpacesOptions {
  /** Delete (the default) or only resolve the target for a confirmation preview. */
  readonly apply?: boolean;
  /**
   * The space ids a confirmation preview showed. When supplied to a deleting
   * call, the ids the target addresses at that moment must match this set
   * exactly; otherwise nothing is removed and the outcome is refused with
   * {@link EmbeddingResetOutcome.targetChanged}.
   */
  readonly expectedSpaceIds?: readonly string[];
  /**
   * Test seam for the partial-failure branch: what removes one space directory.
   * Production passes nothing and the fs remover below is used.
   */
  readonly removeSpaceDir?: (spaceDir: string) => boolean;
}

/**
 * Delete the spaces the requested target names and return the user-facing
 * receipt. Never throws for a missing target; an IO failure is reported in the
 * receipt (the caller still catches unexpected errors).
 */
export function resetEmbeddingSpaces(input: ResetEmbeddingSpacesInput): string {
  return resetEmbeddingSpacesWithReceipt(input).message;
}

/**
 * The same reset, with the facts a confirmation/readback surface needs.
 *
 * Resolution runs before anything is deleted, and it runs for every target: the
 * `current` target needs the resolved directory and `model`/`all` report it as
 * the resulting state. Settings that cannot resolve (for example an endpoint
 * backend with no endpoint) therefore fail before anything is touched.
 */
export function resetEmbeddingSpacesWithReceipt(
  input: ResetEmbeddingSpacesInput,
  options: ResetEmbeddingSpacesOptions = {},
): EmbeddingResetOutcome {
  const { scope, target, root } = input;
  const apply = options.apply !== false;
  const removeSpaceDir = options.removeSpaceDir ?? deleteSpaceDir;
  const currentSpaceDir = resolveEmbeddingSpace(scope.agentId, input.settings, {
    root,
  }).spaceDir;
  const currentSpaceExisted = existsSync(currentSpaceDir);
  const candidates = resolveResetTargets(input, currentSpaceDir).filter(
    (spaceDir) =>
      isSpaceDirInsideRoot(spaceDir, root, scope.agentId) &&
      existsSync(spaceDir),
  );
  const matched = candidates.map(factOfSpace);
  // A deleting call may name the set its preview showed. Resolution above is
  // recomputed now, so the comparison and the removals below happen against the
  // same directory listing: a space that appeared, disappeared or changed its
  // recorded model between the two calls makes the sets differ, and the whole
  // call is refused before the first directory is touched.
  const expectedSpaceIds = options.expectedSpaceIds;
  if (
    apply &&
    expectedSpaceIds !== undefined &&
    !sameSpaceIdSet(
      expectedSpaceIds,
      matched.map((space) => space.spaceId),
    )
  ) {
    return {
      matched,
      removed: [],
      failedSpaceIds: [],
      remainingSpaces: listEmbeddingSpaceDirs(scope.agentId, { root }).length,
      currentSpaceExists: existsSync(currentSpaceDir),
      requiresRebuild: false,
      message: targetChangedReceipt(matched.length),
      targetChanged: true,
      expectedSpaceIds: sortedSpaceIds(expectedSpaceIds),
      currentSpaceIds: sortedSpaceIds(matched.map((space) => space.spaceId)),
    };
  }
  const removed: EmbeddingResetSpaceFact[] = [];
  const failedSpaceIds: string[] = [];
  if (apply) {
    for (let index = 0; index < candidates.length; index += 1) {
      const spaceDir = candidates[index];
      const fact = matched[index];
      if (spaceDir === undefined || fact === undefined) continue;
      if (removeSpaceDir(spaceDir)) {
        removed.push(fact);
      } else {
        failedSpaceIds.push(fact.spaceId);
      }
    }
  }
  const currentSpaceExists = existsSync(currentSpaceDir);
  return {
    matched,
    removed,
    failedSpaceIds,
    remainingSpaces: listEmbeddingSpaceDirs(scope.agentId, { root }).length,
    currentSpaceExists,
    requiresRebuild: currentSpaceExisted && !currentSpaceExists,
    message: apply
      ? resetReceipt(
          scope,
          target,
          removed.length,
          failedSpaceIds.length,
          root,
          input.settings,
        )
      : previewReceipt(target, input.settings, matched.length),
  };
}

/** A space directory this module may remove: exactly `<root>/<agent>/<space>`. */
export function isSpaceDirInsideRoot(
  spaceDir: string,
  root: string,
  agentId: string,
): boolean {
  const spaceId = spaceDir.slice(spaceDir.lastIndexOf(sep) + 1);
  if (!SAFE_SEGMENT.test(agentId) || !SAFE_SEGMENT.test(spaceId)) return false;
  if (spaceId === EMBEDDING_MEMORY_DIR_NAME) return false;
  const expected = join(resolve(root), agentId, spaceId);
  return resolve(spaceDir) === expected;
}

/** The receipt fact for one stored space: its id and the model it recorded. */
function factOfSpace(spaceDir: string): EmbeddingResetSpaceFact {
  return { spaceId: basename(spaceDir), model: readSpaceModelId(spaceDir) };
}

/** Whether two id collections name the same set, regardless of order. */
function sameSpaceIdSet(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const id of leftSet) {
    if (!rightSet.has(id)) return false;
  }
  return true;
}

/** A de-duplicated, sorted id list: the refusal reports ids only. */
function sortedSpaceIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

/** The receipt for a confirm whose target no longer matches its preview. */
function targetChangedReceipt(currentSpaces: number): string {
  return [
    "The stored vector spaces changed since the preview; nothing was deleted.",
    `The target now addresses ${currentSpaces} space${currentSpaces === 1 ? "" : "s"}.`,
    "Preview again to confirm the current set.",
  ].join("\n");
}

/** The `modelId` recorded by the newest readable unit of one space. */
function readSpaceModelId(spaceDir: string): string | null {
  for (const unit of listEmbeddingSpaceUnitKeys(spaceDir)) {
    const unitDir =
      unit.kind === "memory"
        ? join(
            spaceDir,
            EMBEDDING_MEMORY_DIR_NAME,
            unit.unitKey.slice(EMBEDDING_MEMORY_DIR_NAME.length + 1),
          )
        : join(spaceDir, unit.unitKey);
    const pointer = readEmbeddingIndexPointer(unitDir);
    if (!pointer.ok) continue;
    try {
      const metaPath = join(
        embeddingGenerationDir(unitDir, pointer.pointer.generation),
        EMBEDDING_INDEX_FILE_NAMES.meta,
      );
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as {
        modelId?: unknown;
      };
      if (typeof parsed.modelId === "string" && parsed.modelId.length > 0) {
        return parsed.modelId;
      }
    } catch {
      // A unit whose meta cannot be read does not identify the space; keep looking.
    }
  }
  return null;
}

function resolveResetTargets(
  input: ResetEmbeddingSpacesInput,
  currentSpaceDir: string,
): string[] {
  const { scope, target, root } = input;
  if (target.kind === "current") return [currentSpaceDir];
  const spaces = listEmbeddingSpaceDirs(scope.agentId, { root });
  if (target.kind === "all") return spaces.map((space) => space.spaceDir);
  const wanted = target.model.trim();
  return spaces
    .filter((space) => readSpaceModelId(space.spaceDir) === wanted)
    .map((space) => space.spaceDir);
}

/**
 * Invalidate a space's units (pointer first, then generations) and remove the
 * now-empty directory. Only paths validated by {@link isSpaceDirInsideRoot} are
 * ever touched.
 */
function deleteSpaceDir(spaceDir: string): boolean {
  for (const unit of listEmbeddingSpaceUnitKeys(spaceDir)) {
    removeEmbeddingUnitIndex(spaceDir, unit.unitKey);
  }
  try {
    rmSync(spaceDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function resetReceipt(
  scope: EmbeddingRuntimeScope,
  target: EmbeddingResetTarget,
  removed: number,
  failed: number,
  root: string,
  settings: ResolvedEmbeddingSettings,
): string {
  const what = describeTarget(target, settings);
  if (removed === 0) {
    return `No matching vector space found for ${what} under ${join(root, scope.agentId)}; nothing was deleted.`;
  }
  const lines = [
    `Deleted ${removed} vector space${removed === 1 ? "" : "s"} (${what}).`,
    "Transcripts, memory files and settings are untouched.",
    "Run /recall embedding build to rebuild the index when you want it back.",
  ];
  if (failed > 0) {
    lines.push(
      `${failed} space directory could not be fully removed; run the reset again to finish the cleanup.`,
    );
  }
  return lines.join("\n");
}

/** The confirmation preview: what a confirmed call would delete, and nothing else. */
function previewReceipt(
  target: EmbeddingResetTarget,
  settings: ResolvedEmbeddingSettings,
  matched: number,
): string {
  const what = describeTarget(target, settings);
  if (matched === 0) {
    return `No matching vector space found for ${what}; there is nothing to delete.`;
  }
  return [
    `Would delete ${matched} vector space${matched === 1 ? "" : "s"} (${what}).`,
    "Transcripts, memory files and settings are untouched.",
    "Nothing was deleted. Run the reset again with confirm to delete them.",
  ].join("\n");
}

function describeTarget(
  target: EmbeddingResetTarget,
  settings: ResolvedEmbeddingSettings,
): string {
  if (target.kind === "all") return "every stored vector space for this agent";
  if (target.kind === "model") {
    return `the stored vector space for model "${target.model}"`;
  }
  return `the stored vector space for the current model (${settings.model})`;
}
