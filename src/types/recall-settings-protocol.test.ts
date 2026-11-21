/**
 * Wire contract for P-11's `recall_settings_*` family (《53-1》§2.2).
 *
 * Two claims: the wire spelling is the **non-prefixed** semantic name (the
 * stored keys carry `recall…`, the response says `recall_settings` already), and
 * the snapshot is exactly the ten knobs — not the vector index's switch, not
 * anything else `ResolvedRecallSettings` might grow.
 *
 * The handler owns behaviour; this file pins shapes and the key mapping a client
 * has to agree with.
 */
import { describe, expect, test } from "bun:test";
import {
  RECALL_SETTING_DEFAULTS,
  type ResolvedRecallSettings,
} from "@/recall-settings";
import type {
  RecallSettingsGetCommand,
  RecallSettingsGetResponseMessage,
  RecallSettingsPatch,
  RecallSettingsProtocolCommand,
  RecallSettingsProtocolResponseMessage,
  RecallSettingsSetCommand,
  RecallSettingsSetResponseMessage,
  RecallSettingsSnapshot,
} from "@/types/recall-settings-protocol";

const runtime = { agent_id: "agent-1", conversation_id: "conv-1" };

const snapshot: RecallSettingsSnapshot = {
  enabled: true,
  timeoutMs: 1000,
  dedupTurns: 10,
  limit: 3,
  excerptCharacters: 400,
  totalCharacters: 1200,
  minScoreRatio: 0.35,
  diversity: "none",
  excerptLines: 2,
  display: "summary",
};

describe("recall_settings wire spelling", () => {
  test("the snapshot uses the non-prefixed names, never the stored keys", () => {
    expect(Object.keys(snapshot).sort()).toEqual(
      [
        "dedupTurns",
        "display",
        "diversity",
        "enabled",
        "excerptCharacters",
        "excerptLines",
        "limit",
        "minScoreRatio",
        "timeoutMs",
        "totalCharacters",
      ].sort(),
    );
    for (const key of Object.keys(snapshot)) {
      expect(key.startsWith("recall")).toBe(false);
    }
  });

  test("the snapshot is exactly ResolvedRecallSettings, in both directions", () => {
    // Both assignments are compile-time claims: a field the resolver has but the
    // wire lacks (or the reverse) fails here rather than at a client.
    const fromResolved: RecallSettingsSnapshot = RECALL_SETTING_DEFAULTS;
    const toResolved: ResolvedRecallSettings = snapshot;
    expect(fromResolved).toEqual(toResolved);
  });

  test("every knob is optional on the patch and absent means untouched", () => {
    const empty: RecallSettingsPatch = {};
    expect(empty).toEqual({});
    const single: RecallSettingsPatch = { limit: 5 };
    expect(Object.keys(single)).toEqual(["limit"]);
  });
});

describe("recall_settings command shapes", () => {
  test("get carries request correlation and the asking runtime", () => {
    const command: RecallSettingsGetCommand = {
      type: "recall_settings_get",
      request_id: "req-get",
      runtime,
    };
    expect(command.type).toBe("recall_settings_get");
    expect(command.runtime.agent_id).toBe("agent-1");
  });

  test("set carries a patch and the same runtime identity", () => {
    const command: RecallSettingsSetCommand = {
      type: "recall_settings_set",
      request_id: "req-set",
      runtime,
      patch: { limit: 5, display: "full" },
    };
    expect(command.type).toBe("recall_settings_set");
    expect(command.patch).toEqual({ limit: 5, display: "full" });
  });

  test("the command union admits exactly the two commands", () => {
    const commands: RecallSettingsProtocolCommand[] = [
      { type: "recall_settings_get", request_id: "a", runtime },
      { type: "recall_settings_set", request_id: "b", runtime, patch: {} },
    ];
    expect(commands.map((command) => command.type)).toEqual([
      "recall_settings_get",
      "recall_settings_set",
    ]);
  });
});

describe("recall_settings response shapes", () => {
  test("get answers the snapshot or a null with an error", () => {
    const ok: RecallSettingsGetResponseMessage = {
      type: "recall_settings_get_response",
      request_id: "req-get",
      success: true,
      settings: snapshot,
    };
    const failed: RecallSettingsGetResponseMessage = {
      type: "recall_settings_get_response",
      request_id: "req-get",
      success: false,
      settings: null,
      error: "settings unavailable",
    };
    expect(ok.settings?.limit).toBe(3);
    expect(failed.settings).toBeNull();
    expect(failed.error).toBeDefined();
  });

  test("set answers the read-back snapshot, not the patch", () => {
    const okay: RecallSettingsSetResponseMessage = {
      type: "recall_settings_set_response",
      request_id: "req-set",
      success: true,
      settings: { ...snapshot, limit: 5 },
    };
    const rejected: RecallSettingsSetResponseMessage = {
      type: "recall_settings_set_response",
      request_id: "req-set",
      success: false,
      settings: null,
      error: "invalid_recall_settings_patch: limit must be an integer >= 0",
    };
    expect(okay.settings?.limit).toBe(5);
    expect(rejected.settings).toBeNull();
  });

  test("both responses are in the family's response union", () => {
    const responses: RecallSettingsProtocolResponseMessage[] = [
      {
        type: "recall_settings_get_response",
        request_id: "a",
        success: true,
        settings: snapshot,
      },
      {
        type: "recall_settings_set_response",
        request_id: "b",
        success: true,
        settings: snapshot,
      },
    ];
    expect(responses.map((response) => response.type)).toEqual([
      "recall_settings_get_response",
      "recall_settings_set_response",
    ]);
  });
});
