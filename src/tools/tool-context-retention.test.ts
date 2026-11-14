import { describe, expect, test } from "bun:test";
import {
  deferToolContextRelease,
  isToolContextRetained,
  releaseRetainedToolContext,
  retainToolContext,
} from "@/tools/tool-context-retention";

// Each test uses its own context id: the holder counts are module state and
// must not leak between tests.
describe("tool context retention", () => {
  test("keeps a context alive until the last holder releases it", () => {
    const contextId = "retention-count";
    retainToolContext(contextId);
    expect(isToolContextRetained(contextId)).toBe(true);
    retainToolContext(contextId);

    expect(releaseRetainedToolContext(contextId)).toBe(false);
    expect(isToolContextRetained(contextId)).toBe(true);
    expect(releaseRetainedToolContext(contextId)).toBe(false);
    expect(isToolContextRetained(contextId)).toBe(false);
  });

  test("reports a deferred release when the last holder lets go", () => {
    const contextId = "retention-deferred";
    retainToolContext(contextId);

    expect(deferToolContextRelease(contextId)).toBe(true);
    // Still held: the deferral must not release anything yet.
    expect(releaseRetainedToolContext(contextId)).toBe(true);
    expect(isToolContextRetained(contextId)).toBe(false);
    // Consumed: a second release has nothing deferred to run.
    expect(releaseRetainedToolContext(contextId)).toBe(false);
  });

  test("declines to defer a release for a context nobody holds", () => {
    expect(deferToolContextRelease("retention-unheld")).toBe(false);
    expect(isToolContextRetained("retention-unheld")).toBe(false);
  });

  test("ignores a release for a context nobody holds", () => {
    expect(releaseRetainedToolContext("retention-unheld-release")).toBe(false);
    expect(isToolContextRetained("retention-unheld-release")).toBe(false);
  });
});
