/**
 * Inbound guards for `recall_settings_get` / `recall_settings_set` (P-11).
 *
 * The claim this file exists for is the **boundary split**: the guards claim the
 * envelope and stop there. A value-level rejection in the guard would make the
 * router drop the frame (an unclaimed frame is never answered), so an invalid
 * patch would reach the client as a timeout instead of `success: false`. The
 * last block pins that: `{limit: -1}` is a *claimed* command.
 */
import { describe, expect, test } from "bun:test";
import {
  isRecallSettingsGetCommand,
  isRecallSettingsSetCommand,
} from "@/websocket/listener/recall-settings-protocol-inbound";

const runtime = { agent_id: "agent-1", conversation_id: "conv-1" };

const getCommand = {
  type: "recall_settings_get" as const,
  request_id: "req-get",
  runtime,
};

const setCommand = {
  type: "recall_settings_set" as const,
  request_id: "req-set",
  runtime,
  patch: { limit: 5 },
};

describe("recall_settings_get guard", () => {
  test("accepts a complete envelope", () => {
    expect(isRecallSettingsGetCommand(getCommand)).toBe(true);
  });

  test("rejects a missing request id, empty request id or a foreign type", () => {
    for (const invalid of [
      { ...getCommand, request_id: undefined },
      { ...getCommand, request_id: "" },
      { ...getCommand, request_id: 7 },
      { ...getCommand, type: "recall_settings_set" },
      { ...getCommand, type: "usage_aggregate" },
    ]) {
      expect(isRecallSettingsGetCommand(invalid)).toBe(false);
    }
  });

  test("rejects a missing or non-agent runtime scope", () => {
    for (const invalid of [
      { ...getCommand, runtime: undefined },
      { ...getCommand, runtime: {} },
      { ...getCommand, runtime: { agent_id: "agent-1" } },
      { ...getCommand, runtime: { agent_id: "", conversation_id: "conv-1" } },
      { ...getCommand, runtime: { agent_id: null, conversation_id: "conv-1" } },
      { ...getCommand, runtime: { agent_id: "agent-1", conversation_id: "" } },
      { ...getCommand, runtime: "agent-1" },
    ]) {
      expect(isRecallSettingsGetCommand(invalid)).toBe(false);
    }
  });

  test("rejects non-objects", () => {
    for (const invalid of [null, undefined, "recall_settings_get", 42, []]) {
      expect(isRecallSettingsGetCommand(invalid)).toBe(false);
    }
  });

  test("an acting_user_id is tolerated (older peers may send it)", () => {
    expect(
      isRecallSettingsGetCommand({
        ...getCommand,
        runtime: { ...runtime, acting_user_id: "user-1" },
      }),
    ).toBe(true);
  });
});

describe("recall_settings_set guard", () => {
  test("accepts a complete envelope with a patch", () => {
    expect(isRecallSettingsSetCommand(setCommand)).toBe(true);
  });

  test("accepts an empty patch (a no-op that echoes the snapshot)", () => {
    expect(isRecallSettingsSetCommand({ ...setCommand, patch: {} })).toBe(true);
  });

  test("requires a patch object, not a missing/array/scalar one", () => {
    for (const patch of [undefined, null, [], "limit=5", 5]) {
      expect(isRecallSettingsSetCommand({ ...setCommand, patch })).toBe(false);
    }
  });

  test("rejects a missing request id or a non-agent runtime", () => {
    for (const invalid of [
      { ...setCommand, request_id: "" },
      { ...setCommand, request_id: undefined },
      { ...setCommand, runtime: undefined },
      { ...setCommand, runtime: { agent_id: null, conversation_id: "conv-1" } },
    ]) {
      expect(isRecallSettingsSetCommand(invalid)).toBe(false);
    }
  });

  /**
   * The value checks belong to the handler, which owns the key table and can
   * answer an error frame. A guard that rejected these would make them invisible.
   */
  test("claims invalid values so the handler can answer them", () => {
    for (const patch of [
      { limit: -1 },
      { limit: 2.5 },
      { minScoreRatio: 1.5 },
      { diversity: "round-robin" },
      { display: "verbose" },
      { enabled: "false" },
      { excerptLine: 3 },
    ]) {
      expect(isRecallSettingsSetCommand({ ...setCommand, patch })).toBe(true);
    }
  });
});
