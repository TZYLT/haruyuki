import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBackend } from "@/backend/local/local-backend";

describe("local agent storage", () => {
  test("skips and quarantines an unreadable agent record instead of failing to load", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "local-backend-corrupt-"));

    try {
      const backend = new LocalBackend({ storageDir, memfsEnabled: false });
      const agent = await backend.createAgent({
        name: "Survivor",
      } as never);

      const emptyRecord = join(storageDir, "agents", "empty.json");
      await writeFile(emptyRecord, "");

      const reloaded = new LocalBackend({ storageDir, memfsEnabled: false });
      await expect(reloaded.retrieveAgent(agent.id)).resolves.toMatchObject({
        id: agent.id,
        name: "Survivor",
      });
      expect(existsSync(emptyRecord)).toBe(false);
      expect(existsSync(`${emptyRecord}.corrupt`)).toBe(true);

      // The quarantined file is still listed as an agent record candidate, but
      // it no longer carries a `.json` suffix, so a second load ignores it.
      const again = new LocalBackend({ storageDir, memfsEnabled: false });
      await expect(again.retrieveAgent(agent.id)).resolves.toMatchObject({
        id: agent.id,
      });
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("does not throw when the unreadable record cannot be renamed aside", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "local-backend-corrupt-"));

    try {
      const initial = new LocalBackend({ storageDir, memfsEnabled: false });
      const agent = await initial.createAgent({ name: "Survivor" } as never);

      // A 0-byte record is unreadable, and its `.corrupt` destination already
      // exists as a non-empty directory, so the quarantine rename fails.
      const brokenRecord = join(storageDir, "agents", "broken.json");
      await writeFile(brokenRecord, "");
      mkdirSync(`${brokenRecord}.corrupt`);
      writeFileSync(join(`${brokenRecord}.corrupt`, "keep.txt"), "keep");

      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      let reloaded: LocalBackend;
      try {
        reloaded = new LocalBackend({ storageDir, memfsEnabled: false });
      } finally {
        console.warn = originalWarn;
      }

      // Rename failed, so the bad record stays put; the load still succeeded.
      expect(existsSync(brokenRecord)).toBe(true);
      await expect(reloaded.retrieveAgent(agent.id)).resolves.toMatchObject({
        id: agent.id,
        name: "Survivor",
      });
      expect(
        warnings.some((line) =>
          line.includes("Skipped unreadable agent record"),
        ),
      ).toBe(true);
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });
});
