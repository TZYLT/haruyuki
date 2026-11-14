import { describe, expect, test } from "bun:test";
import { getMcpScopeAgentId } from "@/mcp-scope";
import { runWithRuntimeContext } from "@/runtime-context";

describe("MCP scope", () => {
  test("an explicit scope outranks the worker's own agent id", () => {
    expect(
      getMcpScopeAgentId("worker", { HARUYUKI_MCP_AGENT_ID: "parent" }),
    ).toBe("parent");
  });

  test("a blank scope counts as unset and falls back to the worker", () => {
    expect(getMcpScopeAgentId("worker", { HARUYUKI_MCP_AGENT_ID: "" })).toBe(
      "worker",
    );
    expect(getMcpScopeAgentId("worker", { HARUYUKI_MCP_AGENT_ID: "   " })).toBe(
      "worker",
    );
    expect(getMcpScopeAgentId("worker", {})).toBe("worker");
  });

  test("no scope and no worker id stays undefined", () => {
    expect(getMcpScopeAgentId(undefined, {})).toBeUndefined();
    expect(
      getMcpScopeAgentId(undefined, { HARUYUKI_MCP_AGENT_ID: " " }),
    ).toBeUndefined();
  });

  test("resolving the scope never rewrites the worker's identity", () => {
    const env = {
      HARUYUKI_AGENT_ID: "worker",
      HARUYUKI_MCP_AGENT_ID: "parent",
    };
    expect(getMcpScopeAgentId(env.HARUYUKI_AGENT_ID, env)).toBe("parent");
    expect(env).toEqual({
      HARUYUKI_AGENT_ID: "worker",
      HARUYUKI_MCP_AGENT_ID: "parent",
    });
  });

  test("the per-turn runtime scope wins over the ambient process env", () => {
    const scope = runWithRuntimeContext(
      {
        executionSettings: {
          allowed_tools: [],
          disallowed_tools: [],
          disable_memory_guard: false,
          mcp_agent_id: "parent-turn",
        },
      },
      () => getMcpScopeAgentId("worker"),
    );
    expect(scope).toBe("parent-turn");
  });
});
