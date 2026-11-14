import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCreateBody } from "@/backend";
import {
  assertCreateBodyExclusivity,
  BODY_EXCLUSIVE_OPTIONS,
  createAgentFromBody,
  readCreateBody,
  runCreateFromBody,
} from "@/cli/subcommands/agents-body";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "agents-body-test-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

function collectPrints(): {
  errors: string[];
  restore: () => void;
  printed: unknown[];
} {
  const errors: string[] = [];
  const printed: unknown[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  console.log = (...args: unknown[]) => {
    printed.push(args.length === 1 ? args[0] : args.map(String).join(" "));
  };
  return {
    errors,
    printed,
    restore: () => {
      console.error = originalError;
      console.log = originalLog;
    },
  };
}

describe("readCreateBody", () => {
  test("reads a JSON body from stdin when the source is -", async () => {
    const raw = '{"name":"From stdin","model":"anthropic/claude-sonnet-4-6"}';
    let stdinRead = false;
    const body = await readCreateBody("-", {
      isStdinTTY: () => false,
      readStdin: async () => {
        stdinRead = true;
        return raw;
      },
    });

    expect(stdinRead).toBe(true);
    expect(body).toEqual({
      name: "From stdin",
      model: "anthropic/claude-sonnet-4-6",
    });
  });

  test("refuses to block on a TTY stdin and says what to pipe in", async () => {
    let stdinRead = false;
    await expect(
      readCreateBody("-", {
        isStdinTTY: () => true,
        readStdin: async () => {
          stdinRead = true;
          return "{}";
        },
      }),
    ).rejects.toThrow(/expects a JSON body on stdin/);
    expect(stdinRead).toBe(false);
  });

  test("reads a body from a file path", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "body.json");
      writeFileSync(
        path,
        JSON.stringify({ name: "From file", tags: ["file"] }),
      );

      const body = await readCreateBody(path, {
        isStdinTTY: () => false,
        readStdin: async () => {
          throw new Error("stdin must not be read for a file source");
        },
      });

      expect(body).toEqual({ name: "From file", tags: ["file"] });
    });
  });

  test("reports an unreadable file path", async () => {
    await withTempDir(async (dir) => {
      await expect(readCreateBody(join(dir, "missing.json"))).rejects.toThrow(
        /Failed to read agent body from .*missing\.json/,
      );
    });
  });

  test("rejects invalid JSON with the source in the message", async () => {
    await expect(
      readCreateBody("-", {
        isStdinTTY: () => false,
        readStdin: async () => "{not json",
      }),
    ).rejects.toThrow(/Invalid JSON in agent body from -/);
  });

  test("rejects JSON that is not an object", async () => {
    const cases: Array<[text: string, kind: string]> = [
      ["[]", "array"],
      ['["name"]', "array"],
      ['"name"', "string"],
      ["null", "null"],
      ["42", "number"],
      ["true", "boolean"],
    ];

    for (const [text, kind] of cases) {
      await expect(
        readCreateBody("-", {
          isStdinTTY: () => false,
          readStdin: async () => text,
        }),
      ).rejects.toThrow(
        new RegExp(`expected a JSON object, got ${kind}$`, "m"),
      );
    }
  });
});

describe("body flag exclusivity", () => {
  test("lists every flag that composes a body itself", () => {
    expect(BODY_EXCLUSIVE_OPTIONS).toEqual([
      "name",
      "model",
      "personality",
      "description",
      "tags",
    ]);
  });

  for (const flag of BODY_EXCLUSIVE_OPTIONS) {
    test(`rejects --body combined with --${flag}`, () => {
      expect(() =>
        assertCreateBodyExclusivity({ body: "-", [flag]: "value" }),
      ).toThrow(`--body cannot be combined with --${flag}`);
    });
  }

  test("allows --body alone and with --pinned", () => {
    expect(() =>
      assertCreateBodyExclusivity({ body: "-", pinned: true }),
    ).not.toThrow();
  });

  test("reports the conflict before reading settings or the body", async () => {
    let settingsInitialized = false;
    let bodyRead = false;
    const errors: string[] = [];

    const exitCode = await runCreateFromBody(
      { body: "-", model: "anthropic/claude-sonnet-4-6" },
      {
        initializeSettings: async () => {
          settingsInitialized = true;
        },
        printError: (message) => {
          errors.push(message);
        },
        readBody: async () => {
          bodyRead = true;
          return {};
        },
      },
    );

    expect(exitCode).toBe(1);
    expect(errors).toEqual(["--body cannot be combined with --model"]);
    expect(settingsInitialized).toBe(false);
    expect(bodyRead).toBe(false);
  });
});

describe("createAgentFromBody", () => {
  test("prepares memfs, creates, hydrates, pins and re-fetches in order", async () => {
    const rawBody: AgentCreateBody = {
      name: "Body agent",
      tags: ["raw"],
    };
    const created = { id: "agent-body-1", tags: ["raw", "git-memory"] };
    const retrieved = { id: "agent-body-1", name: "Body agent" };
    const order: string[] = [];
    const createCalls: AgentCreateBody[] = [];
    const pinned: string[] = [];

    const result = await createAgentFromBody(
      rawBody,
      { pinned: true },
      {
        prepareBody: async (body) => {
          order.push("prepare");
          return {
            ...body,
            tags: [...(body.tags ?? []), "git-memory"],
          } as AgentCreateBody;
        },
        createAgent: async (body) => {
          order.push("create");
          createCalls.push(body);
          return created;
        },
        hydrateMemfs: async (agent) => {
          order.push(`hydrate:${agent.id}`);
          return agent.tags?.includes("git-memory") ?? false;
        },
        pinAgent: (agentId) => {
          order.push(`pin:${agentId}`);
          pinned.push(agentId);
        },
        retrieveAgent: async (agentId) => {
          order.push(`retrieve:${agentId}`);
          return retrieved;
        },
      },
    );

    expect(order).toEqual([
      "prepare",
      "create",
      "hydrate:agent-body-1",
      "pin:agent-body-1",
      "retrieve:agent-body-1",
    ]);
    // The backend sees the prepared body, byte-for-byte equivalent to the input
    // plus the memfs marker.
    expect(createCalls).toEqual([
      { name: "Body agent", tags: ["raw", "git-memory"] },
    ]);
    expect(pinned).toEqual(["agent-body-1"]);
    expect(result).toEqual({
      agent: retrieved,
      agentId: "agent-body-1",
      memfsEnabled: true,
      pinned: true,
    });
  });

  test("does not pin when --pinned is absent", async () => {
    let pinCalls = 0;
    const result = await createAgentFromBody(
      { name: "Unpinned" },
      {},
      {
        prepareBody: async (body) => body,
        createAgent: async () => ({ id: "agent-unpinned-1", tags: [] }),
        hydrateMemfs: async () => false,
        pinAgent: () => {
          pinCalls += 1;
        },
        retrieveAgent: async () => ({ id: "agent-unpinned-1" }),
      },
    );

    expect(pinCalls).toBe(0);
    expect(result.pinned).toBe(false);
    expect(result.memfsEnabled).toBe(false);
  });
});

describe("runCreateFromBody", () => {
  test("reads - from stdin, creates, and prints only the agent JSON", async () => {
    const rawBody: AgentCreateBody = {
      name: "Body agent",
      system: "RAW-SYSTEM-PROMPT-THAT-MUST-NOT-BE-ECHOED",
    };
    const created = { id: "agent-body-1", tags: ["git-memory"] };
    const retrieved = { id: "agent-body-1", name: "Body agent" };
    const order: string[] = [];
    const createCalls: AgentCreateBody[] = [];
    const printed: unknown[] = [];
    const errors: string[] = [];

    const exitCode = await runCreateFromBody(
      { body: "-", pinned: true },
      {
        initializeSettings: async () => {
          order.push("init");
        },
        readBody: async (source) => {
          order.push(`read:${source}`);
          return rawBody;
        },
        createAgent: async (body) => {
          order.push("create");
          createCalls.push(body);
          return created;
        },
        hydrateMemfs: async (agent) => {
          order.push(`hydrate:${agent.id}`);
          return true;
        },
        pinAgent: (agentId) => {
          order.push(`pin:${agentId}`);
        },
        retrieveAgent: async (agentId) => {
          order.push(`retrieve:${agentId}`);
          return retrieved;
        },
        printJson: (value) => {
          printed.push(value);
        },
        printError: (message) => {
          errors.push(message);
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(order).toEqual([
      "init",
      "read:-",
      "create",
      "hydrate:agent-body-1",
      "pin:agent-body-1",
      "retrieve:agent-body-1",
    ]);
    expect(createCalls).toEqual([rawBody]);

    expect(printed).toHaveLength(1);
    const output = JSON.stringify(printed[0], null, 2);
    expect(JSON.parse(output)).toEqual(retrieved);
    expect(output).toContain("agent-body-1");
    expect(output).not.toContain("RAW-SYSTEM-PROMPT-THAT-MUST-NOT-BE-ECHOED");
  });

  test("creates from a real file path", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "body.json");
      writeFileSync(
        path,
        JSON.stringify({ name: "File agent", tags: ["file"] }),
      );
      const createCalls: AgentCreateBody[] = [];
      const printed: unknown[] = [];
      const errors: string[] = [];

      const exitCode = await runCreateFromBody(
        { body: path },
        {
          initializeSettings: async () => {},
          createAgent: async (body) => {
            createCalls.push(body);
            return { id: "agent-file-1", tags: body.tags ?? [] };
          },
          hydrateMemfs: async () => true,
          retrieveAgent: async () => ({ id: "agent-file-1" }),
          printJson: (value) => {
            printed.push(value);
          },
          printError: (message) => {
            errors.push(message);
          },
        },
      );

      expect(exitCode).toBe(0);
      expect(errors).toEqual([]);
      expect(createCalls).toEqual([{ name: "File agent", tags: ["file"] }]);
      expect(printed).toHaveLength(1);
      expect(printed[0]).toEqual({ id: "agent-file-1" });
    });
  });

  test("returns exit 1 for a non-object body", async () => {
    const errors: string[] = [];
    const exitCode = await runCreateFromBody(
      { body: "-" },
      {
        initializeSettings: async () => {},
        readBody: async (source) =>
          readCreateBody(source, {
            isStdinTTY: () => false,
            readStdin: async () => "[]",
          }),
        printError: (message) => {
          errors.push(message);
        },
      },
    );

    expect(exitCode).toBe(1);
    expect(errors).toEqual([
      "Invalid agent body from -: expected a JSON object, got array",
    ]);
  });

  test("returns exit 1 when stdin is a TTY instead of hanging", async () => {
    const errors: string[] = [];
    const exitCode = await runCreateFromBody(
      { body: "-" },
      {
        initializeSettings: async () => {},
        readBody: async (source) =>
          readCreateBody(source, { isStdinTTY: () => true }),
        printError: (message) => {
          errors.push(message);
        },
      },
    );

    expect(exitCode).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/expects a JSON body on stdin/);
  });

  test("returns exit 1 when the create fails", async () => {
    const errors: string[] = [];
    const exitCode = await runCreateFromBody(
      { body: "-" },
      {
        initializeSettings: async () => {},
        readBody: async () => ({ name: "Broken" }),
        createAgent: async () => {
          throw new Error("backend rejected the body");
        },
        printError: (message) => {
          errors.push(message);
        },
      },
    );

    expect(exitCode).toBe(1);
    expect(errors).toEqual(["backend rejected the body"]);
  });

  test("returns exit 1 for an empty --body value", async () => {
    const errors: string[] = [];
    const exitCode = await runCreateFromBody(
      { body: "" },
      {
        initializeSettings: async () => {},
        printError: (message) => {
          errors.push(message);
        },
      },
    );

    expect(exitCode).toBe(1);
    expect(errors).toEqual([
      "--body requires a JSON body, a file path, or - for stdin",
    ]);
  });

  test("default deps print the agent JSON to stdout", async () => {
    const output = collectPrints();
    try {
      await runCreateFromBody(
        { body: "-" },
        {
          initializeSettings: async () => {},
          readBody: async () => ({ name: "Console" }),
          createAgent: async () => ({ id: "agent-console-1", tags: [] }),
          hydrateMemfs: async () => true,
          retrieveAgent: async () => ({ id: "agent-console-1" }),
        },
      );
    } finally {
      output.restore();
    }

    expect(output.printed).toHaveLength(1);
    const printed = output.printed[0];
    expect(typeof printed).toBe("string");
    expect(JSON.parse(printed as string)).toEqual({
      id: "agent-console-1",
    });
  });
});
