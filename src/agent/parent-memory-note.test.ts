import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildParentMemoryNote } from "@/agent/parent-memory-note";

const ENV_KEYS = [
  "HARUYUKI_HOME",
  "HOME",
  "USERPROFILE",
  "HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL",
  "LETTA_LOCAL_BACKEND_DIR",
] as const;

const originalEnv = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof ENV_KEYS)[number], string | undefined>;

const tempRoots: string[] = [];

function useTempHome(): string {
  const root = mkdtempSync(join(tmpdir(), "haruyuki-parent-memory-note-"));
  tempRoots.push(root);
  process.env.HARUYUKI_HOME = root;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL;
  delete process.env.LETTA_LOCAL_BACKEND_DIR;
  return root;
}

function createMemoryDir(root: string, agentId: string): string {
  const dir = join(root, "agents", agentId, "memory");
  mkdirSync(dir, { recursive: true });
  return dir;
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root && existsSync(root))
      rmSync(root, { recursive: true, force: true });
  }
});

describe("buildParentMemoryNote", () => {
  test("returns undefined when the parent memory directory does not exist", () => {
    const home = useTempHome();
    mkdirSync(join(home, "agents", "agent-parent-empty"), { recursive: true });

    expect(buildParentMemoryNote("agent-parent-empty")).toBeUndefined();
    // The directory exists but is not the memory root.
    expect(
      buildParentMemoryNote(
        "agent-parent-empty",
        join(home, "agents", "agent-parent-empty", "memory"),
      ),
    ).toBeUndefined();
  });

  test("returns a note naming the parent agent and its memory directory", () => {
    const home = useTempHome();
    const memoryDir = createMemoryDir(home, "agent-parent");

    const note = buildParentMemoryNote("agent-parent");

    expect(note).toBeString();
    expect(note).toContain("agent-parent");
    expect(note).toContain(memoryDir);
    expect(note).toContain("Parent memory");
  });

  test("tells the model to use Read/Glob and not Bash", () => {
    const home = useTempHome();
    createMemoryDir(home, "agent-parent-tools");

    const note = buildParentMemoryNote("agent-parent-tools");

    expect(note).toContain("Read and Glob");
    expect(note).toContain("do not use Bash");
    expect(note).toContain("sandbox");
  });

  test("honours an explicit memory root", () => {
    useTempHome();
    const explicit = mkdtempSync(join(tmpdir(), "haruyuki-parent-explicit-"));
    tempRoots.push(explicit);

    expect(buildParentMemoryNote("agent-explicit", explicit)).toContain(
      explicit,
    );
    expect(
      buildParentMemoryNote("agent-explicit", join(explicit, "missing")),
    ).toBeUndefined();
  });

  test("uses the local backend memfs root when that backend is active", () => {
    useTempHome();
    const storage = mkdtempSync(join(tmpdir(), "haruyuki-parent-lc-"));
    tempRoots.push(storage);
    process.env.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL = "1";
    process.env.LETTA_LOCAL_BACKEND_DIR = storage;
    const memfsRoot = join(storage, "memfs", "agent-local-parent", "memory");
    mkdirSync(memfsRoot, { recursive: true });

    const note = buildParentMemoryNote("agent-local-parent");

    expect(note).toContain(memfsRoot);
    expect(note).toContain("agent-local-parent");
  });

  test("returns undefined for a blank parent id", () => {
    useTempHome();

    expect(buildParentMemoryNote("")).toBeUndefined();
    expect(buildParentMemoryNote("   ")).toBeUndefined();
  });
});
