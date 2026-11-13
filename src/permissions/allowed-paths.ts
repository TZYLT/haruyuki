// src/permissions/allowed-paths.ts
// The directories a tool call may touch without asking: the working directory
// plus the configured `additionalDirectories`.
//
// This module owns *which roots count*; `path-boundary.ts` owns *is this path
// inside that root*. `checker.ts` imports both and nothing imports back.

import { resolve } from "node:path";
import { expandFilePath } from "@/utils/file-path";
import { isPathWithin } from "./path-boundary";
import type { PermissionRules } from "./types";

/**
 * Turn one configured directory entry into an absolute root.
 *
 * **Single expansion point for configured roots (A-02 hooks here).**
 * `additionalDirectories` entries are user input: `~/shared`, `$HOME/notes`,
 * `${WORKSPACE}/lib`, relative paths and plain absolute paths all arrive here,
 * and `expandFilePath` is what makes the first three mean what the user wrote.
 * A-02 wires the same expansion into tool arguments; its seam is the tool-argument
 * side, this one stays the only place a *configured* root is expanded.
 *
 * Behaviour note (D27, M1): the entry used to be resolved raw, so `~/shared`
 * became `<workingDirectory>/~/shared` and could never match — the entry was
 * silently dead. Expanding widens the allow-list for such configs; entries
 * without `~` or `$` resolve exactly as before. Release owner records this in
 * the CHANGELOG.
 */
export function resolveAllowedDirectory(
  directory: string,
  workingDirectory: string,
): string {
  return expandFilePath(directory, workingDirectory);
}

/**
 * Every root a file tool may touch without asking, and the set a read-only
 * shell command may read from.
 */
export function getAllowedShellPathRoots(
  permissions: PermissionRules,
  workingDirectory: string,
): string[] {
  const roots = [resolve(workingDirectory)];

  for (const directory of permissions.additionalDirectories ?? []) {
    const root = resolveAllowedDirectory(directory, workingDirectory);
    if (!roots.includes(root)) {
      roots.push(root);
    }
  }

  return roots;
}

/**
 * Check if file path is within allowed directories
 * (working directory + additionalDirectories).
 *
 * The containment test is segment-aware (`path-boundary.ts`): `/repo-other` is
 * not inside `/repo` (the old bare `startsWith` said it was) and a `..` escape
 * is rejected. `filePath` is resolved against `workingDirectory`, not the
 * process cwd, so a relative tool argument keeps its old meaning.
 */
export function isWithinAllowedDirectories(
  filePath: string,
  permissions: PermissionRules,
  workingDirectory: string,
): boolean {
  const absolutePath = resolve(workingDirectory, filePath);

  return getAllowedShellPathRoots(permissions, workingDirectory).some((root) =>
    isPathWithin(absolutePath, root),
  );
}
