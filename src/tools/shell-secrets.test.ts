import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { bash } from "@/tools/impl/bash";
import {
  buildPowerShellCommand,
  POWERSHELL_UTF8_OUTPUT_PREFIX,
} from "@/tools/impl/shell-launchers";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
  type ToolReturnContent,
} from "@/tools/manager";
import { createTempRuntimeScriptCommand } from "@/tools/runtime-script";
import {
  extractSecretEnvFromCommand,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import {
  __testSeedSecretsCache,
  clearSecretsCache,
} from "@/utils/secrets-store";

const TEST_AGENT_ID = "agent-shell-secrets";

const seededSecrets = {
  API_KEY: "sk-12345",
  PASSWORD: "he$$o",
  TOKEN: "$foo$bar",
  BACKTICK: "`whoami`",
  // Vault values now enter the redaction set whether or not the command
  // references `$PROFILE` (U-07 / D21-B), so this fixture must be a
  // credential-shaped value: a low-entropy word here would make the shell
  // redact ordinary text. The short-value exemption is covered separately by
  // SHORT_PROFILE below.
  PROFILE: "profile-value-8f3a2b1c",
  // Four characters, under the eight-character floor: vault values this short
  // stay out of the redaction set on purpose, so they must survive scrubbing.
  SHORT_PROFILE: "prof",
} as const;

afterEach(() => {
  clearSecretsCache(TEST_AGENT_ID);
});

const secretEnv = {
  PASSWORD: seededSecrets.PASSWORD,
  BACKTICK: seededSecrets.BACKTICK,
  TOKEN: seededSecrets.TOKEN,
};

function seedSecrets(): void {
  __testSeedSecretsCache(TEST_AGENT_ID, seededSecrets);
}

function literalSecretCommand(): string {
  return process.platform === "win32"
    ? "Write-Output $PASSWORD; Write-Output $BACKTICK; Write-Output $TOKEN"
    : 'printf "%s\\n%s\\n%s" "$PASSWORD" "$BACKTICK" "$TOKEN"';
}

function expectLiteralSecrets(output: string): void {
  expect(output).toContain("he$$o");
  expect(output).toContain("`whoami`");
  expect(output).toContain("$foo$bar");
}

async function waitForFileContent(
  filePath: string,
  predicate: (content: string) => boolean,
): Promise<string> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const content = readFileSync(filePath, "utf8");
    if (predicate(content)) return content;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for background output in ${filePath}`);
}

function toolReturnText(toolReturn: ToolReturnContent): string {
  return typeof toolReturn === "string"
    ? toolReturn
    : toolReturn
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
}

describe("shell secret env extraction", () => {
  test("extracts only referenced known secrets", async () => {
    await seedSecrets();
    expect(
      extractSecretEnvFromCommand("$API_KEY:$PASSWORD:$UNKNOWN", TEST_AGENT_ID),
    ).toEqual({
      API_KEY: seededSecrets.API_KEY,
      PASSWORD: seededSecrets.PASSWORD,
    });
  });

  test("deduplicates repeated references", async () => {
    await seedSecrets();
    expect(
      extractSecretEnvFromCommand("$API_KEY and $API_KEY", TEST_AGENT_ID),
    ).toEqual({
      API_KEY: seededSecrets.API_KEY,
    });
  });

  test("returns empty object when no secrets are referenced", async () => {
    await seedSecrets();
    expect(extractSecretEnvFromCommand("echo hello", TEST_AGENT_ID)).toEqual(
      {},
    );
  });
});

describe("shell secret scrubbing", () => {
  test("replaces secret values with NAME=<REDACTED>", async () => {
    await seedSecrets();
    expect(
      scrubSecretsFromString(`key=${seededSecrets.API_KEY}`, seededSecrets),
    ).toBe("key=API_KEY=<REDACTED>");
  });

  test("scrubs shell-sensitive secret values literally", async () => {
    await seedSecrets();
    expect(
      scrubSecretsFromString(
        `pw=${seededSecrets.PASSWORD} x=${seededSecrets.BACKTICK}`,
        seededSecrets,
      ),
    ).toBe("pw=PASSWORD=<REDACTED> x=BACKTICK=<REDACTED>");
  });
});

describe("shell secret execution", () => {
  test("PowerShell aliases dynamically injected secret env vars", () => {
    const command = buildPowerShellCommand("Write-Output $API_KEY", [
      "API_KEY",
      "BAD;Write-Output pwned",
    ]);

    expect(command).toContain("$API_KEY = $env:API_KEY");
    expect(command).not.toContain("BAD;Write-Output pwned");
    expect(command.startsWith(POWERSHELL_UTF8_OUTPUT_PREFIX)).toBe(true);
    expect(command.endsWith("Write-Output $API_KEY")).toBe(true);
  });

  test("Bash expands injected secret env values literally", async () => {
    const result = await bash({
      command: literalSecretCommand(),
      description: "Test secret env expansion",
      secretEnv,
    });

    expect(result.status).toBe("success");
    expectLiteralSecrets(result.content[0]?.text ?? "");
  });

  // U-07 / D21-B: every vault value of at least eight characters joins the
  // redaction set for the invocation, whether or not the command references it.
  // This replaces the older "does not scrub an unused low-entropy secret"
  // expectation, which assumed an unreferenced value was never redacted; that
  // assumption is exactly what U-07 overturns. The short-value exemption is a
  // separate, still-current contract, so both halves are pinned here.
  test("scrubs an unreferenced vault secret but leaves a short one alone", async () => {
    await seedSecrets();
    const context = await prepareToolExecutionContextForSpecificTools(
      ["Bash"],
      {
        runtimeContext: {
          agentId: TEST_AGENT_ID,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
      },
    );

    try {
      // The command prints the values literally and never expands $PROFILE or
      // $SHORT_PROFILE, so any scrubbing below comes from the vault-wide set.
      const command =
        process.platform === "win32"
          ? `Write-Output ${seededSecrets.PROFILE}; Write-Output ${seededSecrets.SHORT_PROFILE}`
          : `printf '%s\\n%s' '${seededSecrets.PROFILE}' '${seededSecrets.SHORT_PROFILE}'`;
      const result = await executeTool(
        "Bash",
        { command, description: "Print vault values" },
        { toolContextId: context.contextId },
      );

      const text = toolReturnText(result.toolReturn);
      expect(result.status).toBe("success");
      expect(text).not.toContain(seededSecrets.PROFILE);
      expect(text).toContain("PROFILE=<REDACTED>");
      // The four-character value is below MIN_SECRET_VALUE_LENGTH and must keep
      // its original text: short-value exemption is unchanged by U-07. Assert the
      // last output line exactly — `toContain("prof")` would also pass on the
      // longer PROFILE value, so it cannot prove the short one survived.
      const lastLine = text.trim().split(/\r?\n/).at(-1);
      expect(lastLine).toBe(seededSecrets.SHORT_PROFILE);
      expect(text).not.toContain("SHORT_PROFILE=<REDACTED>");
    } finally {
      releaseToolExecutionContext(context.contextId);
    }
  });

  test("keeps background output scoped to the launch secrets", async () => {
    await seedSecrets();
    const context = await prepareToolExecutionContextForSpecificTools(
      ["Bash"],
      {
        runtimeContext: {
          agentId: TEST_AGENT_ID,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
      },
    );

    const runtimeScript = createTempRuntimeScriptCommand(
      "const value = process.env.PASSWORD ?? ''; process.stdout.write(value.slice(0, 2)); setTimeout(() => process.stdout.write(value.slice(2)), 25)",
    );
    try {
      const launched = await executeTool(
        "Bash",
        {
          command: `${runtimeScript.command} $PASSWORD`,
          description: "Print a split background secret",
          run_in_background: true,
        },
        { toolContextId: context.contextId },
      );
      const launchedText = toolReturnText(launched.toolReturn);
      const taskId = launchedText.match(/ID: (bash_\d+)/)?.[1];
      const outputFile = launchedText.match(/Output file: (.+)/)?.[1];
      expect(taskId).toBeString();
      expect(outputFile).toBeString();

      const output = await waitForFileContent(outputFile as string, (content) =>
        content.includes("PASSWORD=<REDACTED>"),
      );
      expect(output).toContain("PASSWORD=<REDACTED>");
      expect(output).not.toContain(seededSecrets.PASSWORD);
    } finally {
      releaseToolExecutionContext(context.contextId);
      runtimeScript.cleanup();
    }
  });

  test("executeTool injects and scrubs referenced shell secrets", async () => {
    await seedSecrets();
    const command = literalSecretCommand();
    const context = await prepareToolExecutionContextForSpecificTools(
      ["Bash"],
      {
        runtimeContext: {
          agentId: TEST_AGENT_ID,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
      },
    );

    try {
      const calls = [
        ["Bash", { command, description: "Test shell secrets" }],
      ] as const;

      for (const [toolName, args] of calls) {
        const result = await executeTool(toolName, args, {
          toolContextId: context.contextId,
        });
        const output = toolReturnText(result.toolReturn);

        expect(result.status).toBe("success");
        expect(output).toContain("PASSWORD=<REDACTED>");
        expect(output).toContain("BACKTICK=<REDACTED>");
        expect(output).toContain("TOKEN=<REDACTED>");
        expect(output).not.toContain(seededSecrets.PASSWORD);
        expect(output).not.toContain(seededSecrets.BACKTICK);
        expect(output).not.toContain(seededSecrets.TOKEN);
      }
    } finally {
      releaseToolExecutionContext(context.contextId);
    }
  });
});
