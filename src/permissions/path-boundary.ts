// src/permissions/path-boundary.ts
// Lexical containment check for permission path decisions.
//
// Only `node:path` is imported. `allowed-paths.ts` depends on this module and
// `checker.ts` depends on `allowed-paths.ts`, so the graph stays a line:
// nothing here may import back into its callers (the M1 fallback against a
// checker <-> allowed-paths import cycle).

import { posix, win32 } from "node:path";

/**
 * Which `node:path` flavour a check runs against. Passing it explicitly keeps
 * the Windows rules testable on POSIX and vice versa; omit it for production
 * behaviour, which is always the host platform's.
 */
export type PathImplementation = "posix" | "win32";

/** The host platform's `node:path` flavour. */
export const nativePathImplementation: PathImplementation =
  process.platform === "win32" ? "win32" : "posix";

/**
 * True when `child` is `root` itself or lies below it.
 *
 * Both sides are `resolve`d with the selected implementation, so `.`, `..`,
 * separator spelling and trailing separators are folded before the comparison.
 * `node:path` normalises both separator characters on win32, so no separate
 * normalisation pass is needed: a leading-slash MSYS-style value (`/c/Users/me`)
 * resolves against the current drive root, which is the same path `fs` opens
 * for that spelling. The comparison is a `relative()` result, not a string
 * prefix: `/a/bc` is **not** inside `/a/b`, and a file named `..notes` **is**
 * inside its directory. On win32 both sides are lower-cased first, because the
 * filesystem treats ordinary paths case-insensitively.
 *
 * False for anything that resolves away from the root: a `..` escape, another
 * drive, or another UNC share. An empty relative result (the two sides are the
 * same path) is true.
 *
 * Each side is resolved on its own, never against the other: a relative `child`
 * resolves against the process cwd, so a caller holding a working directory must
 * resolve it first (`isWithinAllowedDirectories` does).
 *
 * Known boundary (asserted as such in `path-boundary.test.ts`): this is lexical
 * only. 8.3 short names, junctions/symlinks, extended-length path prefixes and
 * non-normalised Unicode are not resolved — use `realpath` for those.
 */
export function isPathWithin(
  child: string,
  root: string,
  pathImpl: PathImplementation = nativePathImplementation,
): boolean {
  const path = pathImpl === "win32" ? win32 : posix;
  const resolvedChild = path.resolve(child);
  const resolvedRoot = path.resolve(root);
  const relativePath =
    pathImpl === "win32"
      ? win32.relative(resolvedRoot.toLowerCase(), resolvedChild.toLowerCase())
      : posix.relative(resolvedRoot, resolvedChild);

  if (relativePath === "") {
    return true;
  }
  if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`)) {
    return false;
  }
  return !path.isAbsolute(relativePath);
}
