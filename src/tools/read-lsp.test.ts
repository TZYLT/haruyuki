import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runWithRuntimeContext } from "@/runtime-context";
import { TestDirectory } from "@/test-utils/test-fs";
import { read_lsp } from "@/tools/impl/read-lsp";

describe("ReadLSP tool", () => {
  let testDir: TestDirectory;

  afterEach(() => {
    testDir?.cleanup();
  });

  test("reads a plain path relative to the runtime working directory", async () => {
    testDir = new TestDirectory();
    testDir.createFile("notes.md", "hello from read-lsp\n");

    const result = await runWithRuntimeContext(
      { workingDirectory: testDir.path },
      () => read_lsp({ file_path: "notes.md" }),
    );

    expect(String(result.content)).toContain("hello from read-lsp");
  });

  test("reads a path built from a variable (A-02)", async () => {
    // The base Read tool owns the expansion; ReadLSP only wraps it, so this
    // pins that a "$NAME" argument reaches the file instead of a literal
    // "<cwd>/$NAME" directory.
    testDir = new TestDirectory();
    testDir.createFile("via-env.md", "opened through a variable\n");

    const previous = process.env.HARUYUKI_A02_LSP_DIR;
    process.env.HARUYUKI_A02_LSP_DIR = testDir.path;
    try {
      const result = await runWithRuntimeContext(
        { workingDirectory: join(testDir.path, "elsewhere") },
        () => read_lsp({ file_path: "$HARUYUKI_A02_LSP_DIR/via-env.md" }),
      );

      expect(String(result.content)).toContain("opened through a variable");
    } finally {
      if (previous === undefined) delete process.env.HARUYUKI_A02_LSP_DIR;
      else process.env.HARUYUKI_A02_LSP_DIR = previous;
    }
  });
});
