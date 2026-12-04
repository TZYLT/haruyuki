import { describe, expect, test } from "bun:test";
import {
  APP_SERVER_PROTOCOL_VERSION,
  isAppServerInfoResponseMessage,
} from "@/types/app-server-info";
import { parseServerMessage } from "@/websocket/listener/protocol-inbound";
import { buildAppServerInfoResponse } from "./app-server-info";

describe("app-server info protocol", () => {
  test("parses a pre-runtime info request", () => {
    expect(
      parseServerMessage(
        Buffer.from(
          JSON.stringify({
            type: "app_server_info",
            request_id: "info-1",
          }),
        ),
      ),
    ).toEqual({
      type: "app_server_info",
      request_id: "info-1",
    });
  });

  test("rejects info requests without a correlation id", () => {
    expect(
      parseServerMessage(
        Buffer.from(JSON.stringify({ type: "app_server_info" })),
      ),
    ).toBeNull();
  });

  test("reports backend, version, and required client capabilities", () => {
    expect(
      buildAppServerInfoResponse(
        { type: "app_server_info", request_id: "info-2" },
        { backend: "local", version: "0.29.1" },
      ),
    ).toEqual({
      type: "app_server_info_response",
      request_id: "info-2",
      success: true,
      backend: "local",
      letta_code_version: "0.29.1",
      protocol_version: APP_SERVER_PROTOCOL_VERSION,
      capabilities: {
        agent_management: true,
        conversation_management: true,
        memory_management: true,
        runtime_start: true,
        agent_free_conversations: true,
        launch_subagent: true,
        runtime_workspace_sandbox: true,
        runtime_external_tools_update: true,
        structured_outputs: false,
        write_file_base64: true,
        mod_command_receipts: true,
        split_channels: false,
      },
    });
  });

  test("advertises request-correlated receipts for every command", () => {
    // The flag is how a client tells an engine that answers every
    // `execute_command` on `execute_command_response` (mod commands included)
    // from one that only broadcasts the transcript frame.
    for (const backend of ["local", "api"] as const) {
      const response = buildAppServerInfoResponse(
        { type: "app_server_info", request_id: `info-receipts-${backend}` },
        { backend, version: "0.7.0" },
      );
      expect(response.capabilities.mod_command_receipts).toBe(true);
    }
  });

  test("mod_command_receipts stays an optional boolean capability", () => {
    const response = buildAppServerInfoResponse(
      { type: "app_server_info", request_id: "info-receipts-guard" },
      { backend: "local", version: "0.7.0" },
    );
    const olderCapabilities: Record<string, unknown> = {
      ...response.capabilities,
    };
    delete olderCapabilities.mod_command_receipts;
    // An engine from before the patch omits the key and must stay valid.
    expect(
      isAppServerInfoResponseMessage({
        ...response,
        capabilities: olderCapabilities,
      }),
    ).toBe(true);
    expect(
      isAppServerInfoResponseMessage({
        ...response,
        capabilities: { ...response.capabilities, mod_command_receipts: "yes" },
      }),
    ).toBe(false);
  });

  test("advertises base64 write_file support on both backends", () => {
    for (const backend of ["local", "api"] as const) {
      const response = buildAppServerInfoResponse(
        { type: "app_server_info", request_id: `info-base64-${backend}` },
        { backend, version: "0.32.14" },
      );
      expect(response.capabilities.write_file_base64).toBe(true);
      expect(isAppServerInfoResponseMessage(response)).toBe(true);
    }
  });

  test("write_file_base64 stays an optional boolean capability", () => {
    const response = buildAppServerInfoResponse(
      { type: "app_server_info", request_id: "info-guard" },
      { backend: "local", version: "0.29.1" },
    );
    const olderCapabilities: Record<string, unknown> = {
      ...response.capabilities,
    };
    delete olderCapabilities.write_file_base64;
    expect(
      isAppServerInfoResponseMessage({
        ...response,
        capabilities: olderCapabilities,
      }),
    ).toBe(true);
    expect(
      isAppServerInfoResponseMessage({
        ...response,
        capabilities: { ...response.capabilities, write_file_base64: "yes" },
      }),
    ).toBe(false);
  });

  test("advertises structured outputs only for the API backend", () => {
    const response = buildAppServerInfoResponse(
      { type: "app_server_info", request_id: "info-api" },
      { backend: "api", version: "0.32.14" },
    );
    expect(response.capabilities.structured_outputs).toBe(true);
  });
});
