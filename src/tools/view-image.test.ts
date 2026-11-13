import { afterEach, describe, expect, test } from "bun:test";
import { TestDirectory } from "@/test-utils/test-fs";
import { view_image } from "@/tools/impl/view-image";

describe("ViewImage tool", () => {
  let testDir: TestDirectory;

  afterEach(() => {
    testDir?.cleanup();
  });

  test("accepts .heic paths and delegates to image reading", async () => {
    testDir = new TestDirectory();
    const file = testDir.createBinaryFile(
      "photo.heic",
      Buffer.from([0x00, 0x0a, 0x0b, 0x0c]),
    );

    await expect(view_image({ path: file })).rejects.toThrow(
      /Failed to read image file:/,
    );
  });

  test("accepts .heif paths and delegates to image reading", async () => {
    testDir = new TestDirectory();
    const file = testDir.createBinaryFile(
      "photo.heif",
      Buffer.from([0x00, 0x0d, 0x0e, 0x0f]),
    );

    await expect(view_image({ path: file })).rejects.toThrow(
      /Failed to read image file:/,
    );
  });

  test("reads an image under a variable-named directory (A-02)", async () => {
    testDir = new TestDirectory();
    testDir.createBinaryFile(
      "photo.heic",
      Buffer.from([0x00, 0x0a, 0x0b, 0x0c]),
    );
    const previous = process.env.HARUYUKI_A02_IMAGE_DIR;
    process.env.HARUYUKI_A02_IMAGE_DIR = testDir.path;
    try {
      // The error names the resolved file: the raw "$NAME/photo.heic" would
      // fail the extension check first, so reaching "Failed to read image
      // file" proves the argument was expanded before the type check.
      await expect(
        view_image({ path: "$HARUYUKI_A02_IMAGE_DIR/photo.heic" }),
      ).rejects.toThrow(/Failed to read image file:.*photo\.heic/);
    } finally {
      if (previous === undefined) delete process.env.HARUYUKI_A02_IMAGE_DIR;
      else process.env.HARUYUKI_A02_IMAGE_DIR = previous;
    }
  });
});
