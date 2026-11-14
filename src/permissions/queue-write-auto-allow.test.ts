import { afterEach, describe, expect, test } from "bun:test";
import { checkPermission } from "@/permissions/checker";
import { permissionMode } from "@/permissions/mode";
import type { PermissionRules } from "@/permissions/types";

const NO_RULES: PermissionRules = { allow: [], deny: [], ask: [] };
const WORKING_DIR = "/Users/test/project";

afterEach(() => {
  permissionMode.reset();
});

describe("queue-write tools are auto-allowed like DreamNote", () => {
  test.each(["DreamNote", "SendAgentMessage"])(
    "%s is allowed in a standard session without a prompt",
    (tool) => {
      const result = checkPermission(tool, {}, NO_RULES, WORKING_DIR, {
        mode: "standard",
      });
      expect(result.decision).toBe("allow");
      expect(result.reason).toBeDefined();
    },
  );

  test("strict mode does not skip the prompt", () => {
    const result = checkPermission(
      "SendAgentMessage",
      {},
      NO_RULES,
      WORKING_DIR,
      { mode: "strict" },
    );
    expect(result.decision).not.toBe("allow");
  });

  test("an explicit deny rule still wins", () => {
    const result = checkPermission(
      "SendAgentMessage",
      {},
      { allow: [], deny: ["SendAgentMessage"], ask: [] },
      WORKING_DIR,
      { mode: "standard" },
    );
    expect(result.decision).toBe("deny");
  });
});
