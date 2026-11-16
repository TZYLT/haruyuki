import { describe, expect, test } from "bun:test";
import { evictOldestUnretainedContext } from "./execution-context-eviction";
import {
  releaseRetainedToolContext,
  retainToolContext,
} from "./tool-context-retention";

describe("execution-context eviction", () => {
  test("skips the oldest entry when a live holder retained it", () => {
    const contexts = new Map([
      ["oldest-retained", 1],
      ["second", 2],
      ["third", 3],
    ]);
    const retained = new Set(["oldest-retained"]);

    expect(
      evictOldestUnretainedContext(contexts, (id) => retained.has(id)),
    ).toBe(true);
    expect([...contexts.keys()]).toEqual(["oldest-retained", "third"]);
  });

  test("evicts the oldest entry when nothing is retained", () => {
    const contexts = new Map([
      ["a", 1],
      ["b", 2],
    ]);

    expect(evictOldestUnretainedContext(contexts, () => false)).toBe(true);
    expect([...contexts.keys()]).toEqual(["b"]);
  });

  test("reports the all-retained case without deleting anything", () => {
    const contexts = new Map([
      ["a", 1],
      ["b", 2],
    ]);

    expect(evictOldestUnretainedContext(contexts, () => true)).toBe(false);
    expect([...contexts.keys()]).toEqual(["a", "b"]);
  });

  test("defaults to the shared retention registry", () => {
    const contexts = new Map([
      ["ctx-eviction-retained", 1],
      ["ctx-eviction-free", 2],
    ]);
    retainToolContext("ctx-eviction-retained");
    try {
      expect(evictOldestUnretainedContext(contexts)).toBe(true);
      expect([...contexts.keys()]).toEqual(["ctx-eviction-retained"]);
    } finally {
      releaseRetainedToolContext("ctx-eviction-retained");
    }
  });
});
