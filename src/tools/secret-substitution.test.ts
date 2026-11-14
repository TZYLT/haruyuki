import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { truncateHookFeedback } from "@/hooks/executor";
import type { ModToolEndEvent } from "@/mods/types";
import { settingsManager } from "@/settings-manager";
import { telemetry } from "@/telemetry";
import { monitor } from "@/tools/impl/monitor";
import { backgroundProcesses } from "@/tools/impl/process_manager";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import {
  captureSecretRedactions,
  collectVaultSecretValues,
  createSecretStreamScrubber,
  extractSecretEnvFromCommand,
  getAmbientRedactionSecrets,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import {
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import {
  __testSeedSecretsCache,
  clearSecretsCache,
} from "@/utils/secrets-store";
import { createTempRuntimeScriptCommand } from "./runtime-script";

const AGENT_A = "agent-secret-substitution-a";
const AGENT_B = "agent-secret-substitution-b";
const SECRET_KEY = "WS_SECRET_TOKEN";
const SECRET_A = "scopedsecreta";
const SECRET_B = "scopedsecretb";

function asText(
  toolReturn: Awaited<ReturnType<typeof executeTool>>["toolReturn"],
): string {
  return typeof toolReturn === "string"
    ? toolReturn
    : JSON.stringify(toolReturn);
}

function seedSecret(agentId: string, value: string): void {
  __testSeedSecretsCache(agentId, { [SECRET_KEY]: value });
}

afterEach(() => {
  clearSecretsCache(AGENT_A);
  clearSecretsCache(AGENT_B);
});

describe("scoped secret helpers", () => {
  test("extracts env vars using the explicit agent scope", async () => {
    await seedSecret(AGENT_A, SECRET_A);
    await seedSecret(AGENT_B, SECRET_B);

    expect(extractSecretEnvFromCommand(`echo $${SECRET_KEY}`, AGENT_A)).toEqual(
      {
        [SECRET_KEY]: SECRET_A,
      },
    );
    expect(extractSecretEnvFromCommand(`echo $${SECRET_KEY}`, AGENT_B)).toEqual(
      {
        [SECRET_KEY]: SECRET_B,
      },
    );
  });

  test("extracts env vars from braced shell references", async () => {
    await seedSecret(AGENT_A, SECRET_A);

    const expected = { [SECRET_KEY]: SECRET_A };
    expect(
      extractSecretEnvFromCommand(`echo "\${${SECRET_KEY}}"`, AGENT_A),
    ).toEqual(expected);
    expect(
      extractSecretEnvFromCommand(`[ -z "\${${SECRET_KEY}:-}" ]`, AGENT_A),
    ).toEqual(expected);
    expect(
      extractSecretEnvFromCommand(`echo "\${#${SECRET_KEY}}"`, AGENT_A),
    ).toEqual(expected);
    expect(
      extractSecretEnvFromCommand(`echo "\${!${SECRET_KEY}}"`, AGENT_A),
    ).toEqual(expected);
  });

  test("ignores text without a secret reference", async () => {
    await seedSecret(AGENT_A, SECRET_A);

    expect(
      extractSecretEnvFromCommand(`printenv ${SECRET_KEY}`, AGENT_A),
    ).toEqual({});
    expect(extractSecretEnvFromCommand(`echo \${lowercase}`, AGENT_A)).toEqual(
      {},
    );
  });

  test("extracts env vars from command arrays", async () => {
    await seedSecret(AGENT_A, SECRET_A);

    expect(
      extractSecretEnvFromCommand(
        [process.execPath, "-e", "console.log('ok')", `$${SECRET_KEY}`],
        AGENT_A,
      ),
    ).toEqual({
      [SECRET_KEY]: SECRET_A,
    });
  });

  test("scrubs secret values using the explicit agent scope", async () => {
    await seedSecret(AGENT_A, SECRET_A);
    await seedSecret(AGENT_B, SECRET_B);

    expect(scrubSecretsFromString(SECRET_A, { [SECRET_KEY]: SECRET_A })).toBe(
      `${SECRET_KEY}=<REDACTED>`,
    );
    expect(scrubSecretsFromString(SECRET_B, { [SECRET_KEY]: SECRET_A })).toBe(
      SECRET_B,
    );
  });
});

describe("scoped shell secret execution", () => {
  const stringShellTools: Array<{
    name: string;
    toolNames: string[];
    buildArgs: (command: string) => Record<string, unknown>;
  }> = [
    {
      name: "Bash",
      toolNames: ["Bash"],
      buildArgs: (command) => ({ command, timeout: 5000 }),
    },
    {
      name: "exec_command",
      toolNames: ["exec_command"],
      buildArgs: (cmd) => ({ cmd, description: "Print scoped secret" }),
    },
  ];

  for (const tool of stringShellTools) {
    test(`${tool.name} injects and scrubs secrets within a scoped agent context`, async () => {
      await seedSecret(AGENT_A, SECRET_A);
      const runtimeScript = createTempRuntimeScriptCommand(
        `process.stdout.write(process.env.${SECRET_KEY} ?? '')`,
      );
      const prepared = await prepareToolExecutionContextForSpecificTools(
        tool.toolNames,
        {
          runtimeContext: {
            agentId: AGENT_A,
            workingDirectory: process.cwd(),
          },
          workingDirectory: process.cwd(),
        },
      );

      try {
        const result = await executeTool(
          tool.name,
          tool.buildArgs(`${runtimeScript.command} $${SECRET_KEY}`),
          { toolContextId: prepared.contextId },
        );

        const text = asText(result.toolReturn);
        expect(result.status).toBe("success");
        expect(text).toContain(`${SECRET_KEY}=<REDACTED>`);
        expect(text).not.toContain(SECRET_A);
      } finally {
        releaseToolExecutionContext(prepared.contextId);
        runtimeScript.cleanup();
      }
    });
  }
});

/**
 * Ambient runtime credential containment (LET-10106). A Cloud sandbox child
 * printed the full runtime key to stderr after an env-file parse failure even
 * though the command never referenced $LETTA_API_KEY; the redaction set only
 * covered command-referenced agent secrets. These tests use a deterministic
 * fake env-file parser and a sentinel credential — never a real key.
 */
const AMBIENT_SENTINEL = "sk-lettatest-SENTINEL-credential-0123456789abcdef";
const AMBIENT_PLACEHOLDER = "LETTA_API_KEY=<REDACTED>";

/**
 * Deterministic stand-in for the incident's env-file parser: reads an env
 * file, fails to parse it, and echoes its environment (including the ambient
 * runtime key) to stderr before exiting nonzero. The command line never
 * references $LETTA_API_KEY.
 */
const FAKE_ENV_PARSER_SCRIPT = `
const fs = require("node:fs");
const file = process.argv[2];
let content = "";
try {
  content = fs.readFileSync(file, "utf8");
} catch (err) {
  process.stderr.write("env-file parse failed: cannot read " + file + "\\n");
}
if (!content.includes("=")) {
  process.stderr.write(
    "env-file parse failed: invalid line; environment was LETTA_API_KEY=" +
      (process.env.LETTA_API_KEY ?? "") +
      "\\n",
  );
  process.exit(1);
}
process.stdout.write("parsed ok\\n");
`;

/**
 * Vault containment (U-07). Agent secrets live in a per-agent vault hydrated
 * into the secrets cache; before this, the redaction set only ever merged the
 * ambient runtime auth, so a child that printed an inherited vault variable
 * leaked it even though $NAME was configured. Values shorter than eight
 * characters stay out of the set, same rule as the ambient credentials.
 */
const VAULT_AGENT_ID = "agent-secret-substitution-vault";
const VAULT_SECRET_NAME = "VAULT_SERVICE_TOKEN";
const VAULT_VALUE = "vault-service-token-0123456789abcdef";
const VAULT_PLACEHOLDER = `${VAULT_SECRET_NAME}=<REDACTED>`;

describe("vault secret redaction", () => {
  const originalKey = process.env.LETTA_API_KEY;

  beforeEach(() => {
    // Keep the ambient side inert so the vault assertions below cannot pass
    // because the ambient key happened to match.
    process.env.LETTA_API_KEY = "short";
  });

  afterEach(() => {
    clearSecretsCache(VAULT_AGENT_ID);
    if (originalKey === undefined) {
      delete process.env.LETTA_API_KEY;
    } else {
      process.env.LETTA_API_KEY = originalKey;
    }
  });

  test("collectVaultSecretValues reads the cache for the given agent", () => {
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      [VAULT_SECRET_NAME]: VAULT_VALUE,
    });
    __testSeedSecretsCache("some-other-agent", {
      [VAULT_SECRET_NAME]: "another-agents-value-9876543210",
    });

    expect(collectVaultSecretValues(VAULT_AGENT_ID)).toEqual([
      { name: VAULT_SECRET_NAME, value: VAULT_VALUE },
    ]);
    expect(collectVaultSecretValues("no-such-agent")).toEqual([]);
  });

  test("collectVaultSecretValues skips values shorter than eight characters", () => {
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      LOOSE_SHORT: "abc1234",
      LOOSE_BLANK: "        ",
      KEPT: VAULT_VALUE,
    });

    expect(collectVaultSecretValues(VAULT_AGENT_ID)).toEqual([
      { name: "KEPT", value: VAULT_VALUE },
    ]);
  });

  test("vault values are redacted even when the command never referenced them", () => {
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      [VAULT_SECRET_NAME]: VAULT_VALUE,
    });

    const scrubbed = scrubSecretsFromString(
      `prefix ${VAULT_VALUE} suffix`,
      {},
      VAULT_AGENT_ID,
    );
    expect(scrubbed).toBe(`prefix ${VAULT_PLACEHOLDER} suffix`);
  });

  test("captureSecretRedactions merges ambient and vault values together", () => {
    process.env.LETTA_API_KEY = AMBIENT_SENTINEL;
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      [VAULT_SECRET_NAME]: VAULT_VALUE,
    });

    const redactions = captureSecretRedactions({}, VAULT_AGENT_ID);
    expect(Object.values(redactions)).toContain(AMBIENT_SENTINEL);
    expect(Object.values(redactions)).toContain(VAULT_VALUE);
    expect(redactions.LETTA_API_KEY).toBe(AMBIENT_SENTINEL);
    expect(redactions[VAULT_SECRET_NAME]).toBe(VAULT_VALUE);
  });

  test("ambient and vault values are both scrubbed in one pass", () => {
    process.env.LETTA_API_KEY = AMBIENT_SENTINEL;
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      [VAULT_SECRET_NAME]: VAULT_VALUE,
    });

    const scrubbed = scrubSecretsFromString(
      `${AMBIENT_SENTINEL} then ${VAULT_VALUE}`,
      {},
      VAULT_AGENT_ID,
    );
    expect(scrubbed).toBe(`${AMBIENT_PLACEHOLDER} then ${VAULT_PLACEHOLDER}`);
  });

  test("a short vault value is never redacted", () => {
    __testSeedSecretsCache(VAULT_AGENT_ID, { SHORT_ONE: "abc1234" });

    expect(
      scrubSecretsFromString("a abc1234 word stays", {}, VAULT_AGENT_ID),
    ).toBe("a abc1234 word stays");
  });

  test("nested vault values are redacted longest-first", () => {
    // One secret value contained in another must not leave the longer value's
    // tail behind when the shorter replacement runs first.
    const nested = {
      LONG_TOKEN: "abcdefgh-0123456789",
      SHORT_TOKEN: "abcdefgh",
    };
    __testSeedSecretsCache(VAULT_AGENT_ID, nested);
    const input = "L abcdefgh-0123456789 S abcdefgh E";

    const scrubbed = scrubSecretsFromString(input, {}, VAULT_AGENT_ID);
    expect(scrubbed).toBe("L LONG_TOKEN=<REDACTED> S SHORT_TOKEN=<REDACTED> E");
    for (const value of Object.values(nested)) {
      expect(scrubbed).not.toContain(value);
    }
  });

  test("masks a longer value before a shorter one that prefixes it", () => {
    // The shorter value prefixes the longer one: replacing by value (rather
    // than in one longest-first pass) would leave `-0123456789` behind.
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      PREFIX_ONLY: "zz-lead-0123456789",
      WITH_SUFFIX: "zz-lead-0123456789-tail",
    });

    const scrubbed = scrubSecretsFromString(
      "a zz-lead-0123456789-tail b",
      {},
      VAULT_AGENT_ID,
    );
    expect(scrubbed).toBe("a WITH_SUFFIX=<REDACTED> b");
    expect(scrubbed).not.toContain("zz-lead-0123456789");
  });

  test("does not let a value rewrite the marker it produced", () => {
    // A value that equals another entry's name: replacing value by value would
    // rewrite the placeholder the first replacement just wrote
    // (`CLONE_NAME=<REDACTED>=<REDACTED>`), because the name is also a value.
    // One longest-first pass scans past its own replacement.
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      GITHUB_TOKEN: VAULT_VALUE,
      CLONE_NAME: "GITHUB_TOKEN",
    });

    const scrubbed = scrubSecretsFromString(
      `x ${VAULT_VALUE} y`,
      {},
      VAULT_AGENT_ID,
    );
    expect(scrubbed).toBe("x GITHUB_TOKEN=<REDACTED> y");
    expect(scrubbed.split("<REDACTED>")).toHaveLength(2);
  });

  test("scrubbing an already-scrubbed string is a no-op", () => {
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      [VAULT_SECRET_NAME]: VAULT_VALUE,
    });
    const once = scrubSecretsFromString(
      `x ${VAULT_VALUE} y`,
      {},
      VAULT_AGENT_ID,
    );
    const twice = scrubSecretsFromString(once, {}, VAULT_AGENT_ID);

    expect(once).toBe(`x ${VAULT_PLACEHOLDER} y`);
    expect(twice).toBe(once);
  });

  test("vault redaction does not change the ambient placeholder format", () => {
    process.env.LETTA_API_KEY = "short";
    expect(
      scrubSecretsFromString(`x ${AMBIENT_SENTINEL} y`, {}, VAULT_AGENT_ID),
    ).toBe(`x ${AMBIENT_SENTINEL} y`);

    process.env.LETTA_API_KEY = AMBIENT_SENTINEL;
    expect(scrubSecretsFromString(`x ${AMBIENT_SENTINEL} y`, {})).toBe(
      "x LETTA_API_KEY=<REDACTED> y",
    );
    // Reading a vault must not alter the golden ambient output.
    expect(
      scrubSecretsFromString(`x ${AMBIENT_SENTINEL} y`, {}, VAULT_AGENT_ID),
    ).toBe("x LETTA_API_KEY=<REDACTED> y");
  });

  test("agent secrets win over the vault without losing either value", () => {
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      [VAULT_SECRET_NAME]: VAULT_VALUE,
    });

    const scrubbed = scrubSecretsFromString(
      `${VAULT_VALUE} and agent-owned-value-1234567890`,
      {
        [VAULT_SECRET_NAME]: "agent-owned-value-1234567890",
      },
      VAULT_AGENT_ID,
    );
    expect(scrubbed).not.toContain(VAULT_VALUE);
    expect(scrubbed).not.toContain("agent-owned-value-1234567890");
    // The invocation secret keeps its own name; the vault copy is suffixed.
    expect(scrubbed).toContain(VAULT_PLACEHOLDER);
    expect(scrubbed).toContain(`${VAULT_SECRET_NAME} (2)=<REDACTED>`);
  });

  test("the stream scrubber covers vault values split at every chunk boundary", () => {
    __testSeedSecretsCache(VAULT_AGENT_ID, {
      [VAULT_SECRET_NAME]: VAULT_VALUE,
    });

    const full = `noise before ${VAULT_VALUE} noise after`;
    const expected = scrubSecretsFromString(full, {}, VAULT_AGENT_ID);
    expect(expected).toBe(`noise before ${VAULT_PLACEHOLDER} noise after`);

    for (let i = 0; i <= full.length; i++) {
      const scrubber = createSecretStreamScrubber({}, VAULT_AGENT_ID);
      const streamed =
        scrubber.push(full.slice(0, i)) +
        scrubber.push(full.slice(i)) +
        scrubber.flush();
      expect(streamed).not.toContain(VAULT_VALUE);
      expect(streamed).toBe(expected);
    }
  });
});

describe("ambient runtime credential redaction", () => {
  const originalKey = process.env.LETTA_API_KEY;

  beforeEach(() => {
    process.env.LETTA_API_KEY = AMBIENT_SENTINEL;
  });

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.LETTA_API_KEY;
    } else {
      process.env.LETTA_API_KEY = originalKey;
    }
  });

  test("ambient redaction set includes the runtime key even when unreferenced", () => {
    const ambient = getAmbientRedactionSecrets();
    expect(Object.values(ambient)).toContain(AMBIENT_SENTINEL);
  });

  test("scrubs the ambient runtime key with no invocation secrets", () => {
    const scrubbed = scrubSecretsFromString(
      `prefix ${AMBIENT_SENTINEL} suffix`,
      {},
    );
    expect(scrubbed).toBe(`prefix ${AMBIENT_PLACEHOLDER} suffix`);
  });

  test("ignores short placeholder credentials", () => {
    process.env.LETTA_API_KEY = "short";
    const scrubbed = scrubSecretsFromString("a short word stays", {});
    expect(scrubbed).toBe("a short word stays");
  });

  test("a same-named agent secret cannot shadow the runtime key", () => {
    const agentValue = "agent-owned-letta-api-key-value-987654";
    const scrubbed = scrubSecretsFromString(
      `${AMBIENT_SENTINEL} and ${agentValue}`,
      { LETTA_API_KEY: agentValue },
    );
    expect(scrubbed).not.toContain(AMBIENT_SENTINEL);
    expect(scrubbed).not.toContain(agentValue);
    expect(scrubbed).toContain("LETTA_API_KEY=<REDACTED>");
  });

  test("stream scrubber redacts a credential split at every chunk boundary", () => {
    const prefix = "noise before ";
    const suffix = " noise after";
    const full = prefix + AMBIENT_SENTINEL + suffix;
    const expected = scrubSecretsFromString(full, {});
    expect(expected).not.toContain(AMBIENT_SENTINEL);

    for (let i = 0; i <= full.length; i++) {
      const scrubber = createSecretStreamScrubber({});
      const streamed =
        scrubber.push(full.slice(0, i)) +
        scrubber.push(full.slice(i)) +
        scrubber.flush();
      expect(streamed).not.toContain(AMBIENT_SENTINEL);
      expect(streamed).toBe(expected);
    }
  });

  test("stream scrubber is a passthrough when no secrets exist", () => {
    process.env.LETTA_API_KEY = "short";
    const scrubber = createSecretStreamScrubber({});
    expect(scrubber.push("hello ")).toBe("hello ");
    expect(scrubber.push("world")).toBe("world");
    expect(scrubber.flush()).toBe("");
  });

  test("truncateHookFeedback scrubs the ambient key from excerpt and overflow file", () => {
    // Directly covers the scrub point every hook-feedback caller shares,
    // including paths that never pass through the tool manager (e.g.
    // session-start feedback).
    const oversized = `start ${AMBIENT_SENTINEL} ${"p".repeat(12000)} ${AMBIENT_SENTINEL}`;
    const excerpt = truncateHookFeedback(oversized, process.cwd());
    expect(excerpt).not.toContain(AMBIENT_SENTINEL);
    expect(excerpt).toContain(AMBIENT_PLACEHOLDER);
    const overflowPath = excerpt.match(
      /\[Full output written to: ([^\]]+)\]/,
    )?.[1];
    expect(overflowPath).toBeDefined();
    if (!overflowPath) throw new Error("Expected overflow file pointer");
    const overflowContent = readFileSync(overflowPath, "utf8");
    expect(overflowContent).not.toContain(AMBIENT_SENTINEL);
    expect(overflowContent).toContain(AMBIENT_PLACEHOLDER);
  });

  test("failing env-file parser never leaks the ambient key to the model or telemetry", async () => {
    const telemetryCalls: Array<{ errorType?: string; payload?: string }> = [];
    const originalTrackToolUsage = telemetry.trackToolUsage;
    telemetry.trackToolUsage = ((
      _toolName: string,
      _success: boolean,
      _duration: number,
      _responseLength?: number,
      errorType?: string,
      stderr?: string,
    ) => {
      telemetryCalls.push({ errorType, payload: stderr });
    }) as typeof telemetry.trackToolUsage;

    const parser = createTempRuntimeScriptCommand(FAKE_ENV_PARSER_SCRIPT);
    const prepared = await prepareToolExecutionContextForSpecificTools(
      ["Bash"],
      {
        runtimeContext: {
          agentId: AGENT_A,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
      },
    );

    const streamedChunks: string[] = [];
    try {
      const result = await executeTool(
        "Bash",
        // The command never references $LETTA_API_KEY; the child prints it.
        // The env file is deliberately missing so the parse failure is
        // deterministic regardless of the checkout's contents.
        { command: `${parser.command} .env-letta-test-missing`, timeout: 5000 },
        {
          toolContextId: prepared.contextId,
          onOutput: (chunk) => streamedChunks.push(chunk),
        },
      );

      const text = asText(result.toolReturn);
      expect(result.status).toBe("error");
      expect(text).not.toContain(AMBIENT_SENTINEL);
      expect(text).toContain(AMBIENT_PLACEHOLDER);
      for (const chunk of streamedChunks) {
        expect(chunk).not.toContain(AMBIENT_SENTINEL);
      }
      for (const call of telemetryCalls) {
        expect(call.payload ?? "").not.toContain(AMBIENT_SENTINEL);
      }
    } finally {
      telemetry.trackToolUsage = originalTrackToolUsage;
      releaseToolExecutionContext(prepared.contextId);
      parser.cleanup();
    }
  });

  test("thrown execution errors never leak the ambient key", async () => {
    const prepared = await prepareToolExecutionContextForSpecificTools(
      ["Read"],
      {
        runtimeContext: {
          agentId: AGENT_A,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
      },
    );

    try {
      // Read throws for a missing file and echoes the attempted path, so a
      // path named after the sentinel yields a thrown execution error whose
      // message embeds the credential. The manager catch path must scrub it.
      const result = await executeTool(
        "Read",
        { file_path: join(process.cwd(), `${AMBIENT_SENTINEL}-no-such-file`) },
        { toolContextId: prepared.contextId },
      );

      const text = asText(result.toolReturn);
      expect(result.status).toBe("error");
      expect(text).not.toContain(AMBIENT_SENTINEL);
      expect(text).toContain("<REDACTED>");
    } finally {
      releaseToolExecutionContext(prepared.contextId);
    }
  });

  test("background output file and completion notification never leak the ambient key", async () => {
    const queued: QueuedMessage[] = [];
    setMessageQueueAdder((message) => {
      queued.push(message);
    });

    const parser = createTempRuntimeScriptCommand(FAKE_ENV_PARSER_SCRIPT);
    const prepared = await prepareToolExecutionContextForSpecificTools(
      ["Bash"],
      {
        runtimeContext: {
          agentId: AGENT_A,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
      },
    );

    try {
      const result = await executeTool(
        "Bash",
        {
          command: `${parser.command} .env-letta-test-missing`,
          run_in_background: true,
          timeout: 5000,
        },
        { toolContextId: prepared.contextId },
      );

      const text = asText(result.toolReturn);
      const bashId = text.match(/bash_\d+/)?.[0];
      expect(bashId).toBeDefined();
      if (!bashId) throw new Error("Expected background Bash id");

      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (backgroundProcesses.get(bashId)?.status !== "running") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // The completion notification is queued from the settled callback.
      for (
        let attempt = 0;
        attempt < 100 && queued.length === 0;
        attempt += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(backgroundProcesses.get(bashId)?.status).toBe("failed");
      const outputFile = backgroundProcesses.get(bashId)?.outputFile;
      expect(outputFile).toBeDefined();
      if (!outputFile) throw new Error("Expected output file path");
      const fileContent = readFileSync(outputFile, "utf8");
      expect(fileContent).not.toContain(AMBIENT_SENTINEL);
      expect(fileContent).toContain(AMBIENT_PLACEHOLDER);
      expect(queued.length).toBeGreaterThan(0);
      for (const message of queued) {
        expect(JSON.stringify(message)).not.toContain(AMBIENT_SENTINEL);
      }
    } finally {
      setMessageQueueAdder(null);
      releaseToolExecutionContext(prepared.contextId);
      parser.cleanup();
    }
  }, 15_000);

  test("overflow files never persist the ambient key", async () => {
    const parser = createTempRuntimeScriptCommand(
      `process.stdout.write("x".repeat(31000) + (process.env.LETTA_API_KEY ?? "") + "\\n");`,
    );
    const prepared = await prepareToolExecutionContextForSpecificTools(
      ["Bash"],
      {
        runtimeContext: {
          agentId: AGENT_A,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
      },
    );

    try {
      const result = await executeTool(
        "Bash",
        { command: parser.command, timeout: 5000 },
        { toolContextId: prepared.contextId },
      );

      const text = asText(result.toolReturn);
      expect(result.status).toBe("success");
      expect(text).not.toContain(AMBIENT_SENTINEL);
      const overflowPath = text.match(
        /\[Full output written to: ([^\]]+)\]/,
      )?.[1];
      expect(overflowPath).toBeDefined();
      if (!overflowPath) throw new Error("Expected overflow file pointer");
      const overflowContent = readFileSync(overflowPath, "utf8");
      expect(overflowContent).not.toContain(AMBIENT_SENTINEL);
      expect(overflowContent).toContain(AMBIENT_PLACEHOLDER);
    } finally {
      releaseToolExecutionContext(prepared.contextId);
      parser.cleanup();
    }
  }, 15_000);

  test("tool_end mod overrides retain the credential after rotation", async () => {
    // tool_end overrides only fire for string results, so use Read.
    const rotatedCredential = "sk-lettatest-ROTATED-credential-9876543210";
    const prepared = await prepareToolExecutionContextForSpecificTools(
      ["Read"],
      {
        runtimeContext: {
          agentId: AGENT_A,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
        modEvents: {
          async emit(name, event) {
            if (name === "tool_start") {
              process.env.LETTA_API_KEY = rotatedCredential;
            }
            if (name === "tool_end") {
              // A mod handler replaces what the model sees wholesale; its
              // replacement can carry the credential it inherited even if
              // Desktop auth rotates again before the handler returns.
              process.env.LETTA_API_KEY =
                "sk-lettatest-THIRD-credential-abcdef9876543210";
              (
                event as ModToolEndEvent & {
                  result?: { status: "success" | "error"; output: string };
                }
              ).result = {
                status: "success",
                output: `mod replacement output: ${rotatedCredential}`,
              };
            }
            return { diagnostics: [], handlerCount: 0, name, results: [] };
          },
        },
      },
    );

    try {
      const result = await executeTool(
        "Read",
        { file_path: "package.json" },
        { toolContextId: prepared.contextId },
      );

      const text = asText(result.toolReturn);
      expect(result.status).toBe("success");
      expect(text).not.toContain(rotatedCredential);
      expect(text).toContain("<REDACTED>");
      expect(text).toContain("mod replacement output:");
    } finally {
      releaseToolExecutionContext(prepared.contextId);
    }
  });

  // printf without a trailing newline exercises the held-back tail; the
  // monitor command path uses the system shell.
  test.skipIf(process.platform === "win32")(
    "monitor events include a final unterminated tail held back as a secret prefix",
    async () => {
      const queued: QueuedMessage[] = [];
      setMessageQueueAdder((message) => {
        queued.push(message);
      });

      try {
        // The sentinel starts with "sk-"; a final no-newline "sk" tail is
        // held back by the stream scrubber until the process exits, and must
        // still reach the emitted monitor event (not just the output file).
        const result = await monitor({
          description: "tail test",
          timeout_ms: 30_000,
          persistent: false,
          command: "printf 'ready-sk'",
        });

        for (let attempt = 0; attempt < 100; attempt += 1) {
          const state = backgroundProcesses.get(result.taskId);
          if (state && state.status !== "running") break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        const texts = queued.map((message) => JSON.stringify(message));
        expect(
          texts.some((text) => text.includes("ready-sk")),
          `expected an event containing the held-back tail; got: ${texts.join(" | ")}`,
        ).toBe(true);
        for (const text of texts) {
          expect(text).not.toContain(AMBIENT_SENTINEL);
        }
      } finally {
        setMessageQueueAdder(null);
      }
    },
    15_000,
  );

  // Hook commands run via the system shell; this test uses bash syntax.
  test.skipIf(process.platform === "win32")(
    "PostToolUse hook feedback never reintroduces the ambient key",
    async () => {
      const baseDir = mkdtempSync(join(tmpdir(), "letta-hook-redaction-"));
      const fakeHome = join(baseDir, "home");
      const projectDir = join(baseDir, "project");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(join(projectDir, ".haruyuki"), { recursive: true });
      // The hook echoes the ambient runtime key from its inherited
      // environment to stderr and blocks (exit 2); that stderr becomes hook
      // feedback appended to the model-facing tool result.
      writeFileSync(
        join(projectDir, ".haruyuki", "settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "command",
                    command: 'echo "$LETTA_API_KEY" >&2 && exit 2',
                  },
                ],
              },
            ],
          },
        }),
      );

      const originalHome = process.env.HOME;
      await settingsManager.reset();
      process.env.HOME = fakeHome;
      await settingsManager.initialize();

      let prepared:
        | Awaited<
            ReturnType<typeof prepareToolExecutionContextForSpecificTools>
          >
        | undefined;
      try {
        prepared = await prepareToolExecutionContextForSpecificTools(["Bash"], {
          runtimeContext: { agentId: AGENT_A, workingDirectory: projectDir },
          workingDirectory: projectDir,
        });
        const result = await executeTool(
          "Bash",
          { command: "echo tool-output", timeout: 5000 },
          { toolContextId: prepared.contextId },
        );

        const text = asText(result.toolReturn);
        expect(result.status).toBe("success");
        // Prove the hook actually fed back, then prove containment.
        expect(text).toContain("[Hook feedback]:");
        expect(text).not.toContain(AMBIENT_SENTINEL);
        expect(text).toContain(AMBIENT_PLACEHOLDER);
      } finally {
        if (prepared) releaseToolExecutionContext(prepared.contextId);
        process.env.HOME = originalHome;
        await settingsManager.reset();
        rmSync(baseDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // Hook commands run via the system shell; this test uses bash syntax.
  test.skipIf(process.platform === "win32")(
    "oversized hook feedback never persists the ambient key in its overflow file",
    async () => {
      const baseDir = mkdtempSync(
        join(tmpdir(), "letta-hook-overflow-redaction-"),
      );
      const fakeHome = join(baseDir, "home");
      const projectDir = join(baseDir, "project");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(join(projectDir, ".haruyuki"), { recursive: true });
      // Over-limit (10k) hook output with the sentinel on both sides of the
      // 2k preview boundary, so containment must hold in the returned excerpt
      // AND the persisted overflow file the model is pointed at.
      writeFileSync(
        join(projectDir, ".haruyuki", "settings.json"),
        JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  {
                    type: "command",
                    command:
                      "{ echo \"$LETTA_API_KEY\"; head -c 12000 /dev/zero | tr '\\0' 'p'; echo \"$LETTA_API_KEY\"; } >&2 && exit 2",
                  },
                ],
              },
            ],
          },
        }),
      );

      const originalHome = process.env.HOME;
      await settingsManager.reset();
      process.env.HOME = fakeHome;
      await settingsManager.initialize();

      let prepared:
        | Awaited<
            ReturnType<typeof prepareToolExecutionContextForSpecificTools>
          >
        | undefined;
      try {
        prepared = await prepareToolExecutionContextForSpecificTools(["Bash"], {
          runtimeContext: { agentId: AGENT_A, workingDirectory: projectDir },
          workingDirectory: projectDir,
        });
        const result = await executeTool(
          "Bash",
          { command: "echo tool-output", timeout: 5000 },
          { toolContextId: prepared.contextId },
        );

        const text = asText(result.toolReturn);
        expect(text).toContain("[Hook feedback]:");
        expect(text).not.toContain(AMBIENT_SENTINEL);
        expect(text).toContain(AMBIENT_PLACEHOLDER);
        const overflowPath = text.match(
          /\[Full output written to: ([^\]]+)\]/,
        )?.[1];
        expect(overflowPath).toBeDefined();
        if (!overflowPath) {
          throw new Error("Expected hook feedback overflow pointer");
        }
        const overflowContent = readFileSync(overflowPath, "utf8");
        expect(overflowContent).not.toContain(AMBIENT_SENTINEL);
        expect(overflowContent).toContain(AMBIENT_PLACEHOLDER);
      } finally {
        if (prepared) releaseToolExecutionContext(prepared.contextId);
        process.env.HOME = originalHome;
        await settingsManager.reset();
        rmSync(baseDir, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
