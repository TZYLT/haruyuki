/**
 * The hooks configuration guards claim the envelope only: discriminant, request
 * id and that a scope was sent. An unknown scope or a malformed configuration is
 * still this family's frame, so the handler answers it with a refusal the client
 * can correlate instead of the parser dropping it as unknown.
 */
import { describe, expect, test } from "bun:test";
import {
  isHooksConfigGetCommand,
  isHooksConfigSetCommand,
} from "./hooks-protocol-inbound";

describe("isHooksConfigGetCommand", () => {
  test("accepts the three scopes", () => {
    for (const scope of ["user", "project", "project-local"]) {
      expect(
        isHooksConfigGetCommand({
          type: "hooks_config_get",
          request_id: "req-1",
          scope,
        }),
      ).toBe(true);
    }
  });

  test("claims an out-of-range scope too, so the handler can refuse it", () => {
    expect(
      isHooksConfigGetCommand({
        type: "hooks_config_get",
        request_id: "req-1",
        scope: "global",
      }),
    ).toBe(true);
    expect(
      isHooksConfigGetCommand({
        type: "hooks_config_get",
        request_id: "req-1",
        scope: 7,
      }),
    ).toBe(false);
  });

  test("rejects a frame without an id or scope", () => {
    expect(
      isHooksConfigGetCommand({ type: "hooks_config_get", scope: "user" }),
    ).toBe(false);
    expect(
      isHooksConfigGetCommand({
        type: "hooks_config_get",
        request_id: "",
        scope: "user",
      }),
    ).toBe(false);
    expect(
      isHooksConfigGetCommand({ type: "hooks_config_get", request_id: "r" }),
    ).toBe(false);
  });

  test("rejects another discriminant and non-objects", () => {
    expect(
      isHooksConfigGetCommand({
        type: "hooks_config_set",
        request_id: "r",
        scope: "user",
      }),
    ).toBe(false);
    expect(isHooksConfigGetCommand(null)).toBe(false);
    expect(isHooksConfigGetCommand([])).toBe(false);
  });
});

describe("isHooksConfigSetCommand", () => {
  test("claims a frame whose configuration is malformed", () => {
    for (const hooks of [undefined, "nope", 3, [], { PreTooluse: [] }]) {
      expect(
        isHooksConfigSetCommand({
          type: "hooks_config_set",
          request_id: "req-1",
          scope: "user",
          hooks,
        }),
      ).toBe(true);
    }
  });

  test("rejects a frame without the envelope", () => {
    expect(
      isHooksConfigSetCommand({
        type: "hooks_config_set",
        scope: "user",
        hooks: {},
      }),
    ).toBe(false);
    expect(
      isHooksConfigSetCommand({
        type: "hooks_config_set",
        request_id: "r",
        hooks: {},
      }),
    ).toBe(false);
    // A path field is not an envelope field; the engine resolves the layer.
    expect(
      isHooksConfigSetCommand({
        type: "hooks_config_set",
        request_id: "r",
        scope: "project",
        working_directory: "/tmp",
        hooks: {},
      }),
    ).toBe(true);
  });
});
