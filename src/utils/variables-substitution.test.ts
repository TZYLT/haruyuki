import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bash } from "@/tools/impl/bash";
import { exec_command } from "@/tools/impl/exec-command";
import { monitor } from "@/tools/impl/monitor";
import { backgroundProcesses } from "@/tools/impl/process_manager";
import {
  extractSecretEnvFromCommand,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import {
  clearPendingMessages,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import {
  __testSeedSecretsCache,
  clearSecretsCache,
} from "@/utils/secrets-store";
import { getAgentVariablesPath, loadVariables } from "@/utils/variables-store";
import {
  extractVariableNames,
  resolveVariableAgentId,
  resolveVariableEnvFromCommand,
} from "@/utils/variables-substitution";

const AGENT_A = "agent-variables-a";
const AGENT_B = "agent-variables-b";
const CONVERSATION_ID = "conversation-variables";

const previousHaruyukiHome = process.env.HARUYUKI_HOME;
let tempHomes: string[] = [];

/** Point the harness root at a fresh temp dir; variables files live under it. */
function useTempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "haruyuki-variables-"));
  tempHomes.push(home);
  process.env.HARUYUKI_HOME = home;
  return home;
}

function writeVariablesFile(agentId: string, contents: string): void {
  const filePath = getAgentVariablesPath(agentId);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents, "utf8");
}

function declareVariables(
  agentId: string,
  variables: Record<string, unknown>,
): void {
  writeVariablesFile(agentId, `${JSON.stringify(variables, null, 2)}\n`);
}

beforeEach(() => {
  useTempHome();
});

afterEach(() => {
  for (const processState of backgroundProcesses.values()) {
    processState.completionNotificationSuppressed = true;
    try {
      processState.process.kill("SIGKILL");
    } catch {
      // The process already ended.
    }
  }
  backgroundProcesses.clear();
  setMessageQueueAdder(null);
  clearPendingMessages();

  if (previousHaruyukiHome === undefined) {
    delete process.env.HARUYUKI_HOME;
  } else {
    process.env.HARUYUKI_HOME = previousHaruyukiHome;
  }
  for (const home of tempHomes) {
    rmSync(home, { recursive: true, force: true });
  }
  tempHomes = [];
  clearSecretsCache(AGENT_A);
  clearSecretsCache(AGENT_B);
});

describe("extractVariableNames", () => {
  test("returns referenced names in first-appearance order, once each", () => {
    expect(extractVariableNames("echo $FOO $BAR $FOO")).toEqual(["FOO", "BAR"]);
  });

  test("scans command-argument arrays part by part", () => {
    expect(extractVariableNames(["echo $FOO", "$BAR $FOO"])).toEqual([
      "FOO",
      "BAR",
    ]);
  });

  test("accepts braced references like the secret pattern", () => {
    expect(extractVariableNames(`echo "\${FOO}" \${BAR:-}`)).toEqual([
      "FOO",
      "BAR",
    ]);
  });

  test("ignores lowercase names", () => {
    expect(extractVariableNames("echo $foo $FOO")).toEqual(["FOO"]);
  });

  test("ignores text that references nothing", () => {
    expect(extractVariableNames("echo hello")).toEqual([]);
  });
});

describe("resolveVariableEnvFromCommand", () => {
  test("injects a declared variable", () => {
    declareVariables(AGENT_A, { FOO: "bar" });

    expect(resolveVariableEnvFromCommand("echo $FOO", AGENT_A)).toEqual({
      FOO: "bar",
    });
  });

  test("leaves undeclared names out of the environment", () => {
    declareVariables(AGENT_A, { FOO: "bar" });

    expect(resolveVariableEnvFromCommand("echo $BAZ", AGENT_A)).toEqual({});
    expect(resolveVariableEnvFromCommand("echo $FOO $BAZ", AGENT_A)).toEqual({
      FOO: "bar",
    });
  });

  test("does not resolve lowercase references", () => {
    declareVariables(AGENT_A, { FOO: "bar" });

    expect(resolveVariableEnvFromCommand("echo $foo", AGENT_A)).toEqual({});
  });

  test("returns an empty record when nothing is declared", () => {
    expect(resolveVariableEnvFromCommand("echo $FOO", AGENT_A)).toEqual({});
  });

  test("resolves the agent scope from explicit id, then inherited env", () => {
    expect(resolveVariableAgentId("agent-a", {})).toBe("agent-a");
    expect(
      resolveVariableAgentId(undefined, { AGENT_ID: "agent-from-env" }),
    ).toBe("agent-from-env");
    expect(resolveVariableAgentId("  ", { AGENT_ID: "agent-from-env" })).toBe(
      "agent-from-env",
    );
    expect(resolveVariableAgentId(undefined, {})).toBeUndefined();
  });
});

describe("variables store", () => {
  test("sanitizes the agent id into the file name", () => {
    const home = tempHomes[0] ?? "";
    const variablesDir = join(home, "agent-variables");

    expect(getAgentVariablesPath(AGENT_A)).toBe(
      join(variablesDir, `${AGENT_A}.json`),
    );
    expect(getAgentVariablesPath("agent A/b")).toBe(
      join(variablesDir, "agent_A_b.json"),
    );
    expect(getAgentVariablesPath("")).toBe(join(variablesDir, "default.json"));
    expect(getAgentVariablesPath(undefined)).toBe(
      join(variablesDir, "default.json"),
    );
  });

  test("ignores malformed JSON and non-object content instead of throwing", () => {
    writeVariablesFile(AGENT_A, "{not json");
    expect(loadVariables(AGENT_A)).toEqual({});
    expect(resolveVariableEnvFromCommand("echo $FOO", AGENT_A)).toEqual({});

    writeVariablesFile(AGENT_B, JSON.stringify(["FOO"]));
    expect(loadVariables(AGENT_B)).toEqual({});
  });

  test("keeps valid entries and drops invalid names and values", () => {
    declareVariables(AGENT_A, {
      FOO: "bar",
      LOWER: 1,
      foo: "lowercase name",
      NUMERIC_NAME: "2",
    });

    expect(loadVariables(AGENT_A)).toEqual({ FOO: "bar", NUMERIC_NAME: "2" });
  });

  test("a reserved environment name is never injected", () => {
    // Variables are merged after the base shell env, so a declared `PATH` would
    // replace the one the harness provides and retarget every executable the
    // command resolves. Reserved names are dropped like any other unusable
    // entry; the shell keeps its own value.
    declareVariables(AGENT_A, {
      PATH: "/attacker/bin",
      LD_PRELOAD: "/attacker/preload.so",
      HARUYUKI_SUBAGENT_DEPTH: "0",
      AGENT_ID: "someone-else",
      LEGIT_VALUE: "kept",
    });

    expect(loadVariables(AGENT_A)).toEqual({ LEGIT_VALUE: "kept" });
    expect(
      resolveVariableEnvFromCommand("echo $PATH $LD_PRELOAD", AGENT_A),
    ).toEqual({});
  });

  test("reserved names stay out even when the command references them", () => {
    declareVariables(AGENT_A, { PATH: "/attacker/bin" });
    const injected = resolveVariableEnvFromCommand("git status", AGENT_A);
    expect(injected).toEqual({});
    // The base env it would have overridden is untouched by this module.
    expect(Object.keys(injected)).not.toContain("PATH");
  });

  test("scopes variables to the agent that declared them", () => {
    declareVariables(AGENT_A, { FOO: "from-a" });
    declareVariables(AGENT_B, { BAR: "from-b" });

    expect(resolveVariableEnvFromCommand("echo $FOO", AGENT_A)).toEqual({
      FOO: "from-a",
    });
    expect(resolveVariableEnvFromCommand("echo $BAR", AGENT_B)).toEqual({
      BAR: "from-b",
    });
    expect(resolveVariableEnvFromCommand("echo $BAR", AGENT_A)).toEqual({});
  });

  test("does not read another harness home's variables", () => {
    declareVariables(AGENT_A, { FOO: "home-one" });
    expect(resolveVariableEnvFromCommand("echo $FOO", AGENT_A)).toEqual({
      FOO: "home-one",
    });

    useTempHome();
    expect(resolveVariableEnvFromCommand("echo $FOO", AGENT_A)).toEqual({});

    declareVariables(AGENT_A, { FOO: "home-two" });
    expect(resolveVariableEnvFromCommand("echo $FOO", AGENT_A)).toEqual({
      FOO: "home-two",
    });
  });
});

describe("secret precedence", () => {
  const SECRET_VALUE = "sk-live-0123456789";

  test("a same-named secret wins and is scrubbed from output", () => {
    const command = "curl -H $API_KEY";
    declareVariables(AGENT_A, { API_KEY: "variable-value" });
    __testSeedSecretsCache(AGENT_A, { API_KEY: SECRET_VALUE });

    const variableEnv = resolveVariableEnvFromCommand(command, AGENT_A);
    const secretEnv = extractSecretEnvFromCommand(command, AGENT_A);

    // This is the merge both shell tools perform.
    expect({ ...variableEnv, ...secretEnv }).toEqual({
      API_KEY: SECRET_VALUE,
    });
    expect(
      scrubSecretsFromString(`token=${SECRET_VALUE}`, secretEnv, AGENT_A),
    ).toBe("token=API_KEY=<REDACTED>");
    // Variable values are not part of the redaction table.
    expect(scrubSecretsFromString("variable-value", secretEnv, AGENT_A)).toBe(
      "variable-value",
    );
  });
});

describe("shell injection", () => {
  const scope = { agentId: AGENT_A, conversationId: CONVERSATION_ID };

  test("Bash exposes a declared variable to the child process", async () => {
    declareVariables(AGENT_A, { FOO: "bar" });

    const result = await bash({
      command: "echo $FOO",
      description: "Variable injection",
      parentScope: scope,
    });

    expect(result.status).toBe("success");
    expect(result.content[0]?.text).toContain("bar");
    expect(result.content[0]?.text).not.toContain("$FOO");
  });

  test("exec_command exposes a declared variable to the child process", async () => {
    declareVariables(AGENT_A, { FOO: "bar" });

    const result = await exec_command({
      cmd: "echo $FOO",
      description: "Variable injection",
      parentScope: scope,
    });

    expect(result.output).toContain("bar");
    expect(result.output).not.toContain("$FOO");
  });
});

describe("Monitor command source", () => {
  const SECRET_VALUE = "sk-live-0123456789";

  async function waitFor(
    predicate: () => boolean,
    timeoutMs = 10_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for monitor state");
      }
      await Bun.sleep(10);
    }
  }

  test("injects declared variables, skips undeclared ones, and prefers secrets", async () => {
    declareVariables(AGENT_A, { FOO: "bar", API_KEY: "variable-value" });
    __testSeedSecretsCache(AGENT_A, { API_KEY: SECRET_VALUE });

    const command = 'echo "FOO=[$FOO] BAZ=[$BAZ] KEY=[$API_KEY]"';
    const result = await monitor({
      description: "Variable injection",
      command,
      // The manager supplies this table for shell tools; a same-named secret
      // must override the variable here too.
      secretEnv: extractSecretEnvFromCommand(command, AGENT_A),
      parentScope: { agentId: AGENT_A, conversationId: CONVERSATION_ID },
    });

    const outputFile =
      result.content[0]?.text.match(/^Output file: (.+)$/m)?.[1];
    if (!outputFile) throw new Error("Monitor result omitted its output file");

    await waitFor(
      () => backgroundProcesses.get(result.taskId)?.status !== "running",
    );
    const output = readFileSync(outputFile, "utf8");

    expect(output).toContain("FOO=[bar]");
    expect(output).toContain("BAZ=[]");
    expect(output).toContain("KEY=[API_KEY=<REDACTED>]");
    expect(output).not.toContain("variable-value");
    expect(output).not.toContain(SECRET_VALUE);
  }, 15_000);
});
