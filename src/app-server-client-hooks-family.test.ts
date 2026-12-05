/**
 * `hooks_config_get` / `hooks_config_set` wrapper coverage.
 *
 * Same reason as the other additive families' own files: the shared family
 * table's file is close to the source-size ceiling, and this pair has one shape
 * to pin — the discriminant, the scope (never a path) and response correlation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeClient,
  expectFamilyCorrelation,
  FakeSocket,
  sentCommand,
} from "@/test-utils/app-server-client-harness";

afterEach(() => {
  FakeSocket.instances = [];
});

describe("hooks configuration family helpers", () => {
  test("both wrappers send their discriminant and correlate their response", async () => {
    await expectFamilyCorrelation([
      {
        name: "hooksConfigGet",
        expectedType: "hooks_config_get",
        responseType: "hooks_config_get_response",
        body: { scope: "project" },
        invoke: (client) => client.hooksConfigGet({ scope: "project" }),
      },
      {
        name: "hooksConfigSet",
        expectedType: "hooks_config_set",
        responseType: "hooks_config_set_response",
        body: {
          scope: "project-local",
          hooks: { disabled: false, Stop: [{ hooks: [] }] },
        },
        invoke: (client) =>
          client.hooksConfigSet({
            scope: "project-local",
            hooks: { disabled: false, Stop: [{ hooks: [] }] },
          }),
      },
    ]);
  });

  test("the frame carries a scope and no path field", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.hooksConfigSet({
      scope: "user",
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "echo ok" }] },
        ],
      },
    });
    const sent = sentCommand(socket);
    expect(sent).toMatchObject({ type: "hooks_config_set", scope: "user" });
    // The engine resolves the layer itself; a path in the frame would be a
    // client choosing the target, which the protocol does not allow.
    for (const pathField of ["path", "cwd", "working_directory", "workdir"]) {
      expect(sent).not.toHaveProperty(pathField);
    }

    const response = {
      type: "hooks_config_set_response",
      request_id: sent.request_id,
      success: true,
      scope: "user",
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "echo ok" }] },
        ],
      },
    };
    socket.receive(response);
    expect(await pending).toEqual(response as never);
    client.close();
  });
});
