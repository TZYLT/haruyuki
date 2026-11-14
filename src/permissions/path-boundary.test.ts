import { describe, expect, test } from "bun:test";
import {
  isPathWithin,
  nativePathImplementation,
} from "@/permissions/path-boundary";

/**
 * The matrix runs both flavours explicitly so the Windows rules are pinned on
 * every host. Known boundary of the whole module (not a bug to fix here): the
 * comparison is lexical — 8.3 short names, junctions/symlinks, \\?\ prefixes
 * and non-normalised Unicode are not resolved.
 */

describe("isPathWithin (posix)", () => {
  test.each([
    ["the root itself", "/a/b", "/a/b"],
    ["a trailing separator on the root", "/a/b/c", "/a/b/"],
    ["a nested file", "/a/b/src/index.ts", "/a/b"],
    ["a nested directory", "/a/b/c/d/e", "/a/b"],
    ["a dot segment inside the root", "/a/b/./src", "/a/b"],
    ["a '..' that lands back inside", "/a/b/sub/../src", "/a/b"],
    ["a file whose name starts with '..'", "/a/b/..notes", "/a/b"],
    ["a relative child under a relative root", "src/index.ts", "."],
  ])("%s is within", (_label, child, root) => {
    expect(isPathWithin(child, root, "posix")).toBe(true);
  });

  test.each([
    ["a sibling directory sharing the prefix", "/a/bc/file.ts", "/a/b"],
    ["a sibling named like the root plus a suffix", "/a/b-extra", "/a/b"],
    ["a '..' escape", "/a/b/../c/file.ts", "/a/b"],
    ["a relative '..' escape", "../c/file.ts", "/a/b"],
    ["an unrelated branch", "/a/c/d", "/a/b"],
    ["a case-mismatched segment", "/a/B/file.ts", "/a/b"],
  ])("%s is not within", (_label, child, root) => {
    expect(isPathWithin(child, root, "posix")).toBe(false);
  });

  test("the filesystem root contains everything absolute", () => {
    expect(isPathWithin("/a/b/c", "/", "posix")).toBe(true);
  });
});

describe("isPathWithin (win32)", () => {
  test.each([
    ["a nested file", "C:\\a\\b\\d\\e.txt", "C:\\a\\b"],
    ["a differing drive-letter case", "c:\\a\\b\\d", "C:\\a\\b"],
    ["a differing segment case", "C:\\A\\B\\d", "C:\\a\\b"],
    ["forward slashes in the child", "C:/a/b/d.txt", "C:\\a\\b"],
    ["a trailing separator on the root", "C:\\a\\b\\d", "C:\\a\\b\\"],
    ["a file whose name starts with '..'", "C:\\a\\b\\..notes", "C:\\a\\b"],
    [
      "a UNC child below the share",
      "\\\\srv\\share\\dir\\f.txt",
      "\\\\srv\\share",
    ],
  ])("%s is within", (_label, child, root) => {
    expect(isPathWithin(child, root, "win32")).toBe(true);
  });

  test.each([
    ["a sibling sharing the prefix", "C:\\a\\bc\\f.txt", "C:\\a\\b"],
    ["another drive", "D:\\a\\b\\f.txt", "C:\\a\\b"],
    ["a '..' escape", "C:\\a\\b\\..\\..\\x", "C:\\a\\b"],
    ["another UNC share", "\\\\srv\\other\\dir", "\\\\srv\\share"],
    ["an unrelated branch", "C:\\x\\y", "C:\\a\\b"],
  ])("%s is not within", (_label, child, root) => {
    expect(isPathWithin(child, root, "win32")).toBe(false);
  });

  test("two different UNC shares never contain each other", () => {
    expect(isPathWithin("\\\\srv\\share", "\\\\srv\\other", "win32")).toBe(
      false,
    );
  });
});

describe("known lexical boundaries", () => {
  test("an extended-length path prefix is not resolved to its DOS form", () => {
    // Pinned as a boundary in the module comment: the lexical compare answers
    // "outside" (an extra ask) rather than "inside" for a different real path.
    expect(isPathWithin("\\\\?\\C:\\a\\b\\x", "C:\\a\\b", "win32")).toBe(false);
  });

  test("an 8.3 short name is not resolved to its long form", () => {
    expect(isPathWithin("C:\\PROGRA~1\\x", "C:\\Program Files", "win32")).toBe(
      false,
    );
  });
});

describe("path implementation selection", () => {
  test("nativePathImplementation follows the host platform", () => {
    expect(nativePathImplementation).toBe(
      process.platform === "win32" ? "win32" : "posix",
    );
  });

  test("the default implementation is the native one", () => {
    const root = process.platform === "win32" ? "C:\\a\\b" : "/a/b";
    expect(isPathWithin(root, root)).toBe(true);
  });
});
