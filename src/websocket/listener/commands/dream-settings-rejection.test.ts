/**
 * `set_dream_settings` invalid frames are answered, not dropped.
 *
 * The guard used to validate the whole patch, so a frame carrying
 * `{silenceMinutes: -1}` or `scope: "local_project"` never reached
 * `parseServerMessage`'s OR-chain: the router saw an unknown frame, logged
 * `_ws_unparseable`, and the client waited out its timeout with no answer. The
 * family's own handler has always been able to answer these — it validates the
 * scope and writes all-or-nothing — but the guard made that branch unreachable
 * over the wire.
 *
 * The contract this file pins:
 *
 * 1. **The envelope is the guard's job.** A frame with a non-empty request id,
 *    an agent runtime scope and `type: "set_dream_settings"` is claimed even
 *    when its patch or scope is wrong, so the handler can answer it.
 * 2. **The handler's rejection is readable and writes nothing.** The error names
 *    the family prefix and the offending field, and the stored settings record
 *    is byte-identical afterwards.
 * 3. **A valid frame is unchanged.** Same success shape, same read-back, same
 *    persisted keys as before the guard moved.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { settingsManager } from "@/settings-manager";
import type { SetDreamSettingsCommand } from "@/types/dream-protocol";
import { parseServerMessage } from "@/websocket/listener/protocol-inbound";
import { handleDreamProtocolCommand } from "./dream";

const AGENT = "agent-dream-rejection";
const CONVERSATION = "conv-dream-rejection";
const previousHome = process.env.HOME;
const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let testHome: string;

interface Frame {
  type: string;
  request_id: string;
  runtime: { agent_id: string; conversation_id: string };
  settings?: unknown;
  scope?: unknown;
}

function frame(overrides: Partial<Frame> = {}): Frame {
  return {
    type: "set_dream_settings",
    request_id: "req-1",
    runtime: { agent_id: AGENT, conversation_id: CONVERSATION },
    settings: { enabled: true },
    ...overrides,
  };
}

/**
 * Drive the frame through the real inbound parser and the family dispatcher,
 * then await the detached task the router would have queued.
 */
async function wire(payload: unknown): Promise<Record<string, unknown> | null> {
  const parsed = parseServerMessage(Buffer.from(JSON.stringify(payload)));
  if (parsed === null || parsed.type !== "set_dream_settings") {
    return null;
  }
  const sent: Array<Record<string, unknown>> = [];
  const detached: Array<Promise<void>> = [];
  const claimed = handleDreamProtocolCommand(parsed, {
    socket: {} as WebSocket,
    safeSocketSend: (_socket, response) => {
      sent.push(response as Record<string, unknown>);
      return true;
    },
    runDetachedListenerTask: (_name, task) => {
      detached.push(task());
    },
  });
  expect(claimed).toBe(true);
  await Promise.all(detached);
  return (sent.at(-1) as Record<string, unknown> | undefined) ?? null;
}

/** The whole stored settings record; "nothing was written" compares it. */
function storedSettings(): Record<string, unknown> {
  return settingsManager.getSettings() as unknown as Record<string, unknown>;
}

beforeEach(async () => {
  await settingsManager.reset();
  testHome = await mkdtemp(join(tmpdir(), "hryk-dream-rejection-"));
  process.env.HARUYUKI_HOME = testHome;
  process.env.HOME = testHome;
  await settingsManager.initialize();
});

afterEach(async () => {
  await settingsManager.reset();
  await rm(testHome, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousHaruyukiHome === undefined) delete process.env.HARUYUKI_HOME;
  else process.env.HARUYUKI_HOME = previousHaruyukiHome;
});

describe("the inbound parser claims a bad patch so the handler can answer it", () => {
  const badPatches: unknown[][] = [
    [{ enabled: "yes" }],
    [{ silenceMinutes: -1 }],
    [{ pressureThreshold: 1.5 }],
    [{ budgetFactor: 0 }],
    [{ maxPerDay: -1 }],
    [{ timeLimitMinutes: 0 }],
    [{ permissionMode: "root" }],
    [{ idleWindows: [{ start: "9:00", end: "10:00" }] }],
    [{ tiers: { tidy: "yes" } }],
    [{ autoTrigger: "no" }],
  ];

  test.each(badPatches)(
    "a patch of %p parses as set_dream_settings",
    (patch) => {
      const parsed = parseServerMessage(
        Buffer.from(JSON.stringify(frame({ settings: patch }))),
      );
      expect(parsed).not.toBeNull();
      expect(parsed?.type).toBe("set_dream_settings");
    },
  );

  test("an out-of-vocabulary scope and a non-object patch also parse", () => {
    for (const payload of [
      frame({ scope: "local_project" }),
      frame({ settings: null }),
      frame({ settings: "enabled=true" }),
      frame({ settings: undefined }),
    ]) {
      expect(
        parseServerMessage(Buffer.from(JSON.stringify(payload)))?.type,
      ).toBe("set_dream_settings");
    }
  });

  test("the envelope itself is still a shape gate", () => {
    // No request id, wrong runtime, or a different command: still dropped, the
    // same as every other family. Only the *values* moved into the handler.
    for (const payload of [
      { ...frame(), request_id: "" },
      { ...frame(), request_id: undefined },
      { ...frame(), runtime: { agent_id: "", conversation_id: CONVERSATION } },
      { ...frame(), runtime: { agent_id: AGENT } },
      { ...frame(), type: "set_dream_settings_unknown" },
    ]) {
      expect(
        parseServerMessage(Buffer.from(JSON.stringify(payload))),
      ).toBeNull();
    }
  });
});

describe("a rejected frame reads back as a refusal and writes nothing", () => {
  test("an invalid patch names the field and leaves the record untouched", async () => {
    const before = storedSettings();

    const response = await wire(frame({ settings: { silenceMinutes: -1 } }));

    expect(response).toMatchObject({
      type: "set_dream_settings_response",
      request_id: "req-1",
      success: false,
      settings: null,
    });
    expect(String(response?.error)).toContain("invalid_dream_settings_patch");
    expect(String(response?.error)).toContain("silenceMinutes");
    expect(storedSettings()).toEqual(before);
  });

  test("one bad field discards the whole patch, including its valid neighbours", async () => {
    const before = storedSettings();

    const response = await wire(
      frame({
        settings: { enabled: true, tiers: { tidy: false }, maxPerRun: -5 },
      }),
    );

    expect(response?.success).toBe(false);
    expect(String(response?.error)).toContain("maxPerRun");
    // The load-bearing claim: neither the valid `enabled` nor the valid tier
    // write landed.
    expect(storedSettings()).toEqual(before);
    expect(storedSettings().dreamEnabled).toBeUndefined();
  });

  test("an out-of-vocabulary scope is refused with the handler's sentence", async () => {
    const before = storedSettings();

    const response = await wire(frame({ scope: "local_project" }));

    expect(response?.success).toBe(false);
    expect(String(response?.error)).toContain(
      "Unsupported dream settings scope",
    );
    expect(String(response?.error)).toContain("local_project");
    expect(storedSettings()).toEqual(before);
  });

  test("a non-object settings field is refused instead of dereferenced", async () => {
    for (const settings of [null, "enabled=true", 42, true, ["enabled"]]) {
      const response = await wire(frame({ settings }));
      expect(response?.success).toBe(false);
      expect(String(response?.error)).toContain("settings must be an object");
    }
    expect(storedSettings().dreamEnabled).toBeUndefined();
  });
});

describe("a valid frame keeps its previous behaviour", () => {
  test("the default scope writes the global layer and reads it back", async () => {
    const response = await wire(
      frame({
        request_id: "valid-1",
        settings: { enabled: true, tiers: { tidy: false } },
      }),
    );

    expect(response).toMatchObject({
      type: "set_dream_settings_response",
      request_id: "valid-1",
      success: true,
    });
    const settings = response?.settings as {
      enabled: boolean;
      tiers: Record<string, boolean>;
    };
    expect(settings.enabled).toBe(true);
    expect(settings.tiers).toEqual({
      tidy: false,
      think: true,
      task: true,
      wander: true,
    });
    expect(storedSettings().dreamEnabled).toBe(true);
  });

  test("scope agent writes only this agent's override", async () => {
    const response = await wire(
      frame({
        request_id: "valid-2",
        settings: { enabled: true },
        scope: "agent",
      }),
    );

    expect(response?.success).toBe(true);
    expect(storedSettings().dreamEnabled).toBeUndefined();
    const overrides = storedSettings().dreamSettingsByAgent as
      | Record<string, Record<string, unknown>>
      | undefined;
    expect(overrides?.[AGENT]).toMatchObject({ enabled: true });
  });

  test("the empty patch is a successful no-op", async () => {
    const before = storedSettings();
    const response = await wire(frame({ settings: {} }));
    expect(response?.success).toBe(true);
    expect(storedSettings()).toEqual(before);
  });
});

describe("the command type still names a SetDreamSettingsCommand", () => {
  test("a parsed valid frame narrows to the wire type", () => {
    const parsed = parseServerMessage(
      Buffer.from(JSON.stringify(frame())),
    ) as SetDreamSettingsCommand | null;
    expect(parsed?.type).toBe("set_dream_settings");
    expect(parsed?.runtime.agent_id).toBe(AGENT);
  });
});
