/**
 * The reset helper behind `/recall embedding reset` and `embedding_space_reset`.
 *
 * Every case writes real B2 generations into a private temp root, so the
 * assertions are about the directories that actually exist afterwards, not
 * about a mocked filesystem. The three targets, the confirmation preview, the
 * empty target and the partial-failure branch each get their own root so one
 * case cannot hide behind another case's leftovers.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getBuiltinModelManifest } from "@/backend/local/embedding/model-manifest";
import { buildEmbeddingChunkPlan } from "@/backend/local/embedding-chunk";
import {
  type EmbeddingVectorUnit,
  embeddingChunkRecordsFromPlan,
  embeddingVectorUnitDir,
  writeEmbeddingIndex,
} from "@/backend/local/embedding-format";
import { resolveEmbeddingSpace } from "@/backend/local/embedding-space";
import {
  isSpaceDirInsideRoot,
  resetEmbeddingSpaces,
  resetEmbeddingSpacesWithReceipt,
} from "@/cli/helpers/embedding-runtime-reset";
import {
  EMBEDDING_SETTING_DEFAULTS,
  type ResolvedEmbeddingSettings,
} from "@/recall-settings";

const AGENT_ID = "agent-reset";
const OTHER_AGENT_ID = "agent-other";
const DIMENSIONS = 8;
const MODEL_ID = getBuiltinModelManifest().id;

const createdRoots: string[] = [];

function makeRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), "haru-embedding-reset-"));
  createdRoots.push(directory);
  return directory;
}

afterAll(() => {
  for (const directory of createdRoots) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function settings(
  overrides: Partial<ResolvedEmbeddingSettings> = {},
): ResolvedEmbeddingSettings {
  return {
    ...EMBEDDING_SETTING_DEFAULTS,
    enabled: true,
    model: MODEL_ID,
    ...overrides,
  };
}

function unitVector(index: number): Float32Array {
  const value = new Float32Array(DIMENSIONS);
  value[index % DIMENSIONS] = 1;
  return value;
}

/** Write one real B2 generation into the space `spaceSettings` resolves to. */
function writeIndexedUnit(input: {
  root: string;
  agentId: string;
  spaceSettings: ResolvedEmbeddingSettings;
  conversationKey: string;
  modelId?: string;
}): string {
  const space = resolveEmbeddingSpace(input.agentId, input.spaceSettings, {
    root: input.root,
  });
  const unit: EmbeddingVectorUnit = {
    agentId: input.agentId,
    spaceId: space.spaceId,
    conversationKey: input.conversationKey,
  };
  const plan = buildEmbeddingChunkPlan(
    { parentId: "m-1", text: "财务系统的记账方式是每日对账。" },
    { targetTokens: 64, maxTokens: 96, overlapTokens: 0 },
  );
  const records = embeddingChunkRecordsFromPlan(plan);
  const unitDir = embeddingVectorUnitDir(unit, { root: input.root });
  mkdirSync(unitDir, { recursive: true });
  writeEmbeddingIndex({
    unitDir,
    unit,
    modelId: input.modelId ?? space.modelId,
    dimensions: DIMENSIONS,
    records,
    vectors: records.map((_, index) => unitVector(index)),
    coverage: plan.coverage,
  });
  return space.spaceDir;
}

/** Snapshot every file below `directory` (relative path -> bytes). */
function snapshotTree(directory: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const key = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path, key);
      else files.set(key, readFileSync(path, "base64"));
    }
  };
  if (existsSync(directory)) walk(directory, "");
  return files;
}

describe("reset targets", () => {
  test("current deletes only the space the current settings resolve to", () => {
    const root = makeRoot();
    const target = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "float32" }),
      conversationKey: "conv-current",
    });
    const sibling = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "int8" }),
      conversationKey: "conv-sibling",
    });
    const otherAgent = writeIndexedUnit({
      root,
      agentId: OTHER_AGENT_ID,
      spaceSettings: settings(),
      conversationKey: "conv-other",
    });

    const outcome = resetEmbeddingSpacesWithReceipt({
      scope: { agentId: AGENT_ID, conversationId: null },
      target: { kind: "current" },
      settings: settings({ quantization: "float32" }),
      root,
    });

    expect(outcome.matched).toHaveLength(1);
    expect(outcome.matched[0]?.spaceId).toBe(basename(target));
    expect(outcome.matched[0]?.model).toBe(MODEL_ID);
    expect(outcome.removed).toEqual(outcome.matched);
    expect(outcome.failedSpaceIds).toEqual([]);
    expect(outcome.remainingSpaces).toBe(1);
    expect(outcome.currentSpaceExists).toBe(false);
    expect(outcome.requiresRebuild).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(sibling)).toBe(true);
    expect(existsSync(otherAgent)).toBe(true);
  });

  test("model deletes every space whose recorded model matches", () => {
    const root = makeRoot();
    const first = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "float32" }),
      conversationKey: "conv-first",
      modelId: "other-model",
    });
    const second = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "int8" }),
      conversationKey: "conv-second",
      modelId: "other-model",
    });
    const untouched = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      // A third settings combination so this is a third space directory.
      spaceSettings: settings({ chunkTarget: 512 }),
      conversationKey: "conv-keep",
    });

    const outcome = resetEmbeddingSpacesWithReceipt({
      scope: { agentId: AGENT_ID, conversationId: null },
      target: { kind: "model", model: "  other-model  " },
      settings: settings(),
      root,
    });

    expect(outcome.removed.map((space) => space.spaceId).sort()).toEqual(
      [basename(first), basename(second)].sort(),
    );
    expect(outcome.removed.map((space) => space.model)).toEqual([
      "other-model",
      "other-model",
    ]);
    expect(outcome.remainingSpaces).toBe(1);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(untouched)).toBe(true);
  });

  test("all deletes every space for this agent and keeps another agent's", () => {
    const root = makeRoot();
    const first = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "float32" }),
      conversationKey: "conv-all-1",
    });
    const second = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "int8" }),
      conversationKey: "conv-all-2",
    });
    const otherAgent = writeIndexedUnit({
      root,
      agentId: OTHER_AGENT_ID,
      spaceSettings: settings(),
      conversationKey: "conv-other-all",
    });

    const outcome = resetEmbeddingSpacesWithReceipt({
      scope: { agentId: AGENT_ID, conversationId: null },
      target: { kind: "all" },
      settings: settings(),
      root,
    });

    expect(outcome.removed).toHaveLength(2);
    expect(outcome.remainingSpaces).toBe(0);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(otherAgent)).toBe(true);
  });

  test("a model id that looks like a path never reaches another directory", () => {
    const root = makeRoot();
    const otherAgent = writeIndexedUnit({
      root,
      agentId: OTHER_AGENT_ID,
      spaceSettings: settings(),
      conversationKey: "conv-traversal",
    });
    const outcome = resetEmbeddingSpacesWithReceipt({
      scope: { agentId: AGENT_ID, conversationId: null },
      target: { kind: "model", model: `../../${OTHER_AGENT_ID}` },
      settings: settings(),
      root,
    });
    expect(outcome.matched).toEqual([]);
    expect(outcome.removed).toEqual([]);
    expect(outcome.remainingSpaces).toBe(0);
    expect(existsSync(otherAgent)).toBe(true);
  });

  test("only <root>/<agent>/<space> directories pass the path guard", () => {
    const root = makeRoot();
    expect(
      isSpaceDirInsideRoot(join(root, AGENT_ID, "space-1"), root, AGENT_ID),
    ).toBe(true);
    expect(
      isSpaceDirInsideRoot(
        join(root, OTHER_AGENT_ID, "space-1"),
        root,
        AGENT_ID,
      ),
    ).toBe(false);
    expect(
      isSpaceDirInsideRoot(join(root, AGENT_ID, "memory"), root, AGENT_ID),
    ).toBe(false);
    expect(
      isSpaceDirInsideRoot(join(root, AGENT_ID, ".."), root, AGENT_ID),
    ).toBe(false);
    expect(isSpaceDirInsideRoot(join(root, "elsewhere"), root, AGENT_ID)).toBe(
      false,
    );
  });
});

describe("confirmation and empty targets", () => {
  test("a preview resolves the target and deletes nothing", () => {
    const root = makeRoot();
    const target = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings(),
      conversationKey: "conv-preview",
    });
    const outcome = resetEmbeddingSpacesWithReceipt(
      {
        scope: { agentId: AGENT_ID, conversationId: null },
        target: { kind: "current" },
        settings: settings(),
        root,
      },
      { apply: false },
    );
    expect(outcome.matched).toHaveLength(1);
    expect(outcome.removed).toEqual([]);
    expect(outcome.remainingSpaces).toBe(1);
    expect(outcome.currentSpaceExists).toBe(true);
    expect(outcome.requiresRebuild).toBe(false);
    expect(outcome.message).toContain("Would delete 1 vector space");
    expect(outcome.message).toContain("Nothing was deleted");
    expect(existsSync(target)).toBe(true);
  });

  test("no space is stated as nothing deleted, not as a silent success", () => {
    const root = makeRoot();
    const outcome = resetEmbeddingSpacesWithReceipt({
      scope: { agentId: AGENT_ID, conversationId: null },
      target: { kind: "current" },
      settings: settings(),
      root,
    });
    expect(outcome.matched).toEqual([]);
    expect(outcome.removed).toEqual([]);
    expect(outcome.remainingSpaces).toBe(0);
    expect(outcome.currentSpaceExists).toBe(false);
    expect(outcome.message).toContain("nothing was deleted");
    expect(
      resetEmbeddingSpaces({
        scope: { agentId: AGENT_ID, conversationId: null },
        target: { kind: "model", model: "model-never-built" },
        settings: settings(),
        root,
      }),
    ).toContain("nothing was deleted");
  });
});

describe("partial failure and side effects", () => {
  test("a failed space is reported and the other space is still removed", () => {
    const root = makeRoot();
    const first = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "float32" }),
      conversationKey: "conv-partial-1",
    });
    const second = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "int8" }),
      conversationKey: "conv-partial-2",
    });
    const firstId = basename(first);
    const outcome = resetEmbeddingSpacesWithReceipt(
      {
        scope: { agentId: AGENT_ID, conversationId: null },
        target: { kind: "all" },
        settings: settings(),
        root,
      },
      {
        removeSpaceDir: (spaceDir) => {
          if (basename(spaceDir) === firstId) return false;
          rmSync(spaceDir, { recursive: true, force: true });
          return true;
        },
      },
    );
    expect(outcome.removed.map((space) => space.spaceId)).toEqual([
      basename(second),
    ]);
    expect(outcome.failedSpaceIds).toEqual([firstId]);
    expect(outcome.message).toContain("could not be fully removed");
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(false);
    // The retry finishes the cleanup the failed pass left behind.
    const retry = resetEmbeddingSpacesWithReceipt({
      scope: { agentId: AGENT_ID, conversationId: null },
      target: { kind: "all" },
      settings: settings(),
      root,
    });
    expect(retry.removed.map((space) => space.spaceId)).toEqual([firstId]);
    expect(retry.failedSpaceIds).toEqual([]);
    expect(existsSync(first)).toBe(false);
  });

  test("a reset touches nothing outside the targeted space directories", () => {
    const root = makeRoot();
    const target = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "float32" }),
      conversationKey: "conv-side-effect",
    });
    const sibling = writeIndexedUnit({
      root,
      agentId: AGENT_ID,
      spaceSettings: settings({ quantization: "int8" }),
      conversationKey: "conv-side-effect-sibling",
    });
    // Files a hook or executor would live in, plus a settings-shaped file: the
    // reset must not read, write or run any of them.
    const outside = mkdtempSync(join(tmpdir(), "haru-embedding-reset-home-"));
    createdRoots.push(outside);
    mkdirSync(join(outside, "hooks"), { recursive: true });
    writeFileSync(
      join(outside, "hooks", "pre-reset.sh"),
      "#!/bin/sh\ntouch hook-ran\n",
      "utf8",
    );
    writeFileSync(join(outside, "settings.json"), '{"a":1}\n', "utf8");
    const before = snapshotTree(outside);

    resetEmbeddingSpacesWithReceipt({
      scope: { agentId: AGENT_ID, conversationId: null },
      target: { kind: "current" },
      settings: settings({ quantization: "float32" }),
      root,
    });

    expect(existsSync(target)).toBe(false);
    expect(existsSync(sibling)).toBe(true);
    expect(snapshotTree(outside)).toEqual(before);
    expect(existsSync(join(outside, "hook-ran"))).toBe(false);
  });
});
