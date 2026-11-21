/**
 * `recall_settings_get` / `recall_settings_set` (P-11, 《53-2》D-3).
 *
 * The claims that matter:
 *
 * 1. **All-or-nothing.** One invalid field means the settings record is
 *    untouched — asserted by diffing the whole record, not by checking the
 *    response's `success` flag. A half-applied patch that answered `false` would
 *    still leave the turn path in a state nobody asked for.
 * 2. **Read-back, not echo.** The response carries what `readRecallSettings()`
 *    returns after the write, which is the shape the turn path consumes.
 * 3. **The wire spelling is the non-prefixed one**, mapped onto the stored
 *    `recall*` keys by the handler's single table.
 *
 * `settingsManager` is a process-wide singleton: every test resets it, and `HOME`
 * plus `HARUYUKI_HOME` point at a fresh temp tree before `initialize()` so the
 * real `~/.haruyuki` is never read or written.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { RECALL_SETTING_DEFAULTS, readRecallSettings } from "@/recall-settings";
import { settingsManager } from "@/settings-manager";
import type {
  RecallSettingsGetCommand,
  RecallSettingsPatch,
  RecallSettingsSetCommand,
} from "@/types/recall-settings-protocol";
import { APP_SUBDIRS, appHomePath } from "@/utils/app-paths";
import {
  handleRecallSettingsCommand,
  INVALID_RECALL_SETTINGS_PATCH,
} from "@/websocket/listener/commands/recall-settings";
import { isRecallSettingsSetCommand } from "@/websocket/listener/recall-settings-protocol-inbound";

const previousHome = process.env.HOME;
const previousHaruyukiHome = process.env.HARUYUKI_HOME;

let testHome: string;
let sent: Array<Record<string, unknown>>;
let socket: WebSocket;
/** Tasks the family entry handed to `runDetachedListenerTask`. */
let pending: Array<Promise<void>>;

function getCommand(requestId = "req-get"): RecallSettingsGetCommand {
  return {
    type: "recall_settings_get",
    request_id: requestId,
    runtime: { agent_id: "agent-recall", conversation_id: "conv-recall" },
  };
}

function setCommand(
  patch: RecallSettingsPatch,
  requestId = "req-set",
): RecallSettingsSetCommand {
  return {
    type: "recall_settings_set",
    request_id: requestId,
    runtime: { agent_id: "agent-recall", conversation_id: "conv-recall" },
    patch,
  };
}

/**
 * Drive the family entry the way the router does — synchronously claim, then the
 * detached task answers — and await the task so the assertions cannot race it.
 */
async function run(
  command: RecallSettingsGetCommand | RecallSettingsSetCommand,
): Promise<Record<string, unknown>> {
  const claimed = handleRecallSettingsCommand(command, {
    socket,
    safeSocketSend: (_socket, payload) => {
      sent.push(payload as Record<string, unknown>);
      return true;
    },
    runDetachedListenerTask: (_name, task) => {
      pending.push(task());
    },
  });
  expect(claimed).toBe(true);
  await Promise.all(pending.splice(0));
  return sent.at(-1) as Record<string, unknown>;
}

/** The whole stored record, so "nothing was written" is a real comparison. */
function storedSettings(): Record<string, unknown> {
  return settingsManager.getSettings() as unknown as Record<string, unknown>;
}

/**
 * Resolved at call time, not captured: `HARUYUKI_HOME` overrides the harness root
 * outright, so the file is `<temp>/settings.json` here — not `<temp>/.haruyuki/…`.
 * `appHomePath` is the one owner of that rule.
 */
function settingsFilePath(): string {
  return appHomePath([APP_SUBDIRS.settingsFile]);
}

beforeEach(async () => {
  await settingsManager.reset();
  testHome = await mkdtemp(join(tmpdir(), "hryk-recall-settings-"));
  process.env.HOME = testHome;
  process.env.HARUYUKI_HOME = testHome;
  await settingsManager.initialize();
  sent = [];
  pending = [];
  socket = {} as WebSocket;
});

afterEach(async () => {
  await settingsManager.reset();
  await rm(testHome, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
});

describe("recall_settings_get", () => {
  test("a fresh settings file resolves to the documented defaults", async () => {
    const response = await run(getCommand());

    expect(response).toMatchObject({
      type: "recall_settings_get_response",
      request_id: "req-get",
      success: true,
    });
    expect(response.settings).toEqual(RECALL_SETTING_DEFAULTS);
  });

  test("an unavailable settings manager falls back instead of throwing", async () => {
    // `readRecallSettings` swallows the "not initialized" throw and answers the
    // defaults: every reader on the turn path must survive a preference lookup.
    await settingsManager.reset();

    const response = await run(getCommand());

    expect(response.success).toBe(true);
    expect(response.settings).toEqual(RECALL_SETTING_DEFAULTS);
  });

  test("the runtime scope is an identity field, not a filter", async () => {
    // Two different conversations see one global record.
    const first = await run({
      ...getCommand(),
      runtime: { agent_id: "agent-a", conversation_id: "conv-a" },
    });
    const second = await run({
      ...getCommand(),
      runtime: { agent_id: "agent-b", conversation_id: "conv-b" },
    });

    expect(first.settings).toEqual(second.settings);
  });

  test("reports values that were already in the file", async () => {
    settingsManager.updateSettings({
      recallLimit: 7,
      recallDiversity: "split",
      recallDisplay: "silent",
    });
    await settingsManager.flush();

    const response = await run(getCommand());

    expect(response.settings).toMatchObject({
      limit: 7,
      diversity: "split",
      display: "silent",
    });
  });
});

describe("recall_settings_set", () => {
  test("one key writes exactly that key, under its stored name", async () => {
    const response = await run(setCommand({ limit: 5 }));

    expect(response).toMatchObject({
      type: "recall_settings_set_response",
      request_id: "req-set",
      success: true,
    });
    expect(response.settings).toEqual({
      ...RECALL_SETTING_DEFAULTS,
      limit: 5,
    });
    expect(storedSettings().recallLimit).toBe(5);
    expect(readRecallSettings().limit).toBe(5);
  });

  test("several keys write together and read back consistently", async () => {
    const response = await run(
      setCommand({
        enabled: false,
        timeoutMs: 0,
        dedupTurns: 0,
        limit: 0,
        excerptCharacters: 200,
        totalCharacters: 900,
        minScoreRatio: 0,
        diversity: "file",
        excerptLines: 0,
        display: "full",
      }),
    );

    expect(response.success).toBe(true);
    expect(response.settings).toEqual({
      enabled: false,
      timeoutMs: 0,
      dedupTurns: 0,
      limit: 0,
      excerptCharacters: 200,
      totalCharacters: 900,
      minScoreRatio: 0,
      diversity: "file",
      excerptLines: 0,
      display: "full",
    });
    // The response is the reader's answer, not a re-echo of the patch.
    expect(response.settings).toEqual(readRecallSettings());
  });

  test("an empty patch is a successful no-op", async () => {
    const before = storedSettings();
    const response = await run(setCommand({}));

    expect(response.success).toBe(true);
    expect(response.settings).toEqual(RECALL_SETTING_DEFAULTS);
    expect(storedSettings()).toEqual(before);
  });

  test("the write is persisted under the recall keys, not the wire names", async () => {
    await run(setCommand({ limit: 4, display: "silent" }));
    await settingsManager.flush();

    const raw = JSON.parse(
      await readFile(settingsFilePath(), "utf-8"),
    ) as Record<string, unknown>;

    expect(raw.recallLimit).toBe(4);
    expect(raw.recallDisplay).toBe("silent");
    // The wire names must never leak into the stored record.
    expect(raw.limit).toBeUndefined();
    expect(raw.display).toBeUndefined();
  });
});

describe("recall_settings_set all-or-nothing", () => {
  /** Every invalid patch, paired with the field name the error must carry. */
  const invalidPatches: Array<[string, RecallSettingsPatch, string]> = [
    ["negative timeout", { timeoutMs: -1 }, "timeoutMs"],
    ["negative dedup", { dedupTurns: -5 }, "dedupTurns"],
    ["negative limit", { limit: -1 }, "limit"],
    ["negative excerpt", { excerptCharacters: -10 }, "excerptCharacters"],
    ["negative total", { totalCharacters: -10 }, "totalCharacters"],
    ["negative lines", { excerptLines: -1 }, "excerptLines"],
    ["fractional count", { limit: 2.5 }, "limit"],
    ["NaN count", { limit: Number.NaN }, "limit"],
    ["Infinity count", { timeoutMs: Number.POSITIVE_INFINITY }, "timeoutMs"],
    ["string count", { limit: "5" as unknown as number }, "limit"],
    ["ratio above 1", { minScoreRatio: 1.5 }, "minScoreRatio"],
    ["ratio below 0", { minScoreRatio: -0.1 }, "minScoreRatio"],
    ["ratio NaN", { minScoreRatio: Number.NaN }, "minScoreRatio"],
    ["unknown diversity", { diversity: "round-robin" as never }, "diversity"],
    ["unknown display", { display: "verbose" as never }, "display"],
    [
      "non-boolean enabled",
      { enabled: "false" as unknown as boolean },
      "enabled",
    ],
  ];

  for (const [label, patch, field] of invalidPatches) {
    test(`rejects ${label} and names ${field}`, async () => {
      const response = await run(setCommand(patch));

      expect(response.success).toBe(false);
      expect(response.settings).toBeNull();
      expect(typeof response.error).toBe("string");
      expect(response.error).toContain(INVALID_RECALL_SETTINGS_PATCH);
      expect(response.error).toContain(field);
    });
  }

  test("one bad field discards the whole patch, including its valid fields", async () => {
    const before = storedSettings();

    const response = await run(
      setCommand({ limit: 9, display: "full", timeoutMs: -1 }),
    );

    expect(response.success).toBe(false);
    // The two valid neighbours were not written: this is the load-bearing claim.
    expect(storedSettings()).toEqual(before);
    expect(readRecallSettings()).toEqual(RECALL_SETTING_DEFAULTS);
  });

  test("the settings file stays byte-identical on a rejected patch", async () => {
    await run(setCommand({ limit: 6 }));
    await settingsManager.flush();
    const before = await readFile(settingsFilePath(), "utf-8");

    await run(setCommand({ limit: 7, minScoreRatio: 2 }));
    await settingsManager.flush();

    expect(await readFile(settingsFilePath(), "utf-8")).toBe(before);
    expect(readRecallSettings().limit).toBe(6);
  });

  test("a typo'd field is rejected rather than silently dropped", async () => {
    const before = storedSettings();

    const response = await run(
      setCommand({ excerptLine: 3 } as unknown as RecallSettingsPatch),
    );

    expect(response.success).toBe(false);
    expect(response.error).toContain("unknown field");
    expect(response.error).toContain("excerptLine");
    expect(storedSettings()).toEqual(before);
  });
});

describe("minScoreRatio boundaries", () => {
  test("0 and 1 are both writable", async () => {
    for (const ratio of [0, 1]) {
      const response = await run(setCommand({ minScoreRatio: ratio }));
      expect(response.success).toBe(true);
      expect(response.settings).toMatchObject({ minScoreRatio: ratio });
      expect(readRecallSettings().minScoreRatio).toBe(ratio);
    }
  });

  test("a value just outside the range is refused and changes nothing", async () => {
    await run(setCommand({ minScoreRatio: 0.5 }));

    for (const ratio of [1.0001, -0.0001]) {
      const response = await run(setCommand({ minScoreRatio: ratio }));
      expect(response.success).toBe(false);
      expect(readRecallSettings().minScoreRatio).toBe(0.5);
    }
  });

  test("a fraction inside the range is accepted verbatim (no truncation)", async () => {
    const response = await run(setCommand({ minScoreRatio: 0.125 }));
    expect(response.settings).toMatchObject({ minScoreRatio: 0.125 });
  });
});

describe("enum knobs", () => {
  test("every diversity value round-trips", async () => {
    for (const diversity of ["none", "file", "split"] as const) {
      const response = await run(setCommand({ diversity }));
      expect(response.success).toBe(true);
      expect(readRecallSettings().diversity).toBe(diversity);
    }
  });

  test("every display value round-trips", async () => {
    for (const display of ["silent", "summary", "full"] as const) {
      const response = await run(setCommand({ display }));
      expect(response.success).toBe(true);
      expect(readRecallSettings().display).toBe(display);
    }
  });

  test("a case-mismatched or non-string value is refused", async () => {
    const before = storedSettings();
    for (const patch of [
      { display: "Silent" as never },
      { diversity: "FILE" as never },
      { display: 1 as never },
      { diversity: null as never },
    ]) {
      expect((await run(setCommand(patch))).success).toBe(false);
    }
    expect(storedSettings()).toEqual(before);
  });
});

describe("enabled follows the resolver's 'explicit false only' semantics", () => {
  test("explicit false turns recall off", async () => {
    expect((await run(setCommand({ enabled: false }))).success).toBe(true);
    expect(readRecallSettings().enabled).toBe(false);
  });

  test("explicit true turns it back on", async () => {
    await run(setCommand({ enabled: false }));
    expect((await run(setCommand({ enabled: true }))).success).toBe(true);
    expect(readRecallSettings().enabled).toBe(true);
  });

  test("a non-boolean is refused instead of silently leaving recall on", async () => {
    const before = storedSettings();
    // `resolveRecallSettings` reads `recallEnabled !== false`, so writing "false"
    // would *not* disable recall. Accepting it would be a lie about the write.
    for (const value of ["false", 0, null, "true", {}]) {
      const response = await run(setCommand({ enabled: value as never }));
      expect(response.success).toBe(false);
      expect(response.error).toContain("enabled");
    }
    expect(storedSettings()).toEqual(before);
  });
});

describe("family dispatch", () => {
  test("claims both commands and lets others through", () => {
    const context = {
      socket,
      safeSocketSend: () => true,
      runDetachedListenerTask: () => undefined,
    };

    expect(handleRecallSettingsCommand(getCommand(), context)).toBe(true);
    expect(handleRecallSettingsCommand(setCommand({}), context)).toBe(true);
    expect(
      handleRecallSettingsCommand(
        { type: "usage_aggregate", request_id: "x" },
        context,
      ),
    ).toBe(false);
    expect(handleRecallSettingsCommand({}, context)).toBe(false);
    expect(handleRecallSettingsCommand(null, context)).toBe(false);
  });

  test("the guard claims an invalid patch so the handler can answer it", () => {
    // A guard-side rejection would make the router drop the frame unanswered.
    expect(isRecallSettingsSetCommand(setCommand({ limit: -1 }))).toBe(true);
  });

  test("the detached task is named after the command family", () => {
    const names: string[] = [];
    handleRecallSettingsCommand(getCommand(), {
      socket,
      safeSocketSend: () => true,
      runDetachedListenerTask: (taskName) => {
        names.push(taskName);
      },
    });
    expect(names).toEqual(["recall_settings_command"]);
  });

  test("a throwing send path never rejects the detached task", async () => {
    // Nothing awaits this task, so a rejection escaping it would be invisible
    // (and in Bun, an unhandled rejection). The net inside the responder has to
    // hold even when the reporting channel itself throws.
    const tasks: Array<Promise<void>> = [];
    const claimed = handleRecallSettingsCommand(setCommand({ limit: 3 }), {
      socket,
      safeSocketSend: () => {
        throw new Error("socket closed");
      },
      runDetachedListenerTask: (_name, task) => {
        tasks.push(task());
      },
    });

    expect(claimed).toBe(true);
    for (const task of tasks) await expect(task).resolves.toBeUndefined();
    // The write still happened: the failure is the frame, not the preference.
    expect(readRecallSettings().limit).toBe(3);
  });
});
