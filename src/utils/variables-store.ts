/**
 * Agent-scoped variables that the shell tools expose to child processes.
 *
 * There is deliberately no write API: M3 has no variables CLI or protocol, so
 * the file is written by the user or by another component and this module only
 * reads it. Variables and secrets are two separate tables — a variable name that
 * also exists in the secret vault is overridden by the secret at command
 * dispatch, and only secret values are redacted from tool output.
 *
 * Layer: `utils/` (bottom). Reached through `utils/variables-substitution.ts`
 * from `tools/impl/bash.ts` and `tools/impl/exec-command.ts`.
 */

import { existsSync, readFileSync } from "node:fs";
import { appHomePath } from "@/utils/app-paths";
import { debugLog } from "@/utils/debug";

/** Prefix for this module's debug log lines. */
const LOG_PREFIX = "variables";

/** Directory under the harness root holding one JSON file per agent. */
const VARIABLES_DIR = "agent-variables";

/** File stem used when an agent id has no usable path characters. */
const DEFAULT_AGENT_FILE_STEM = "default";

/**
 * Variable names a shell can reference. Same rule as the secret vault's name
 * pattern, so both tables accept exactly the same names.
 */
const VARIABLE_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/**
 * File-name-safe form of an agent id: `[A-Za-z0-9._-]` is kept and everything
 * else becomes `_`. An empty id resolves to `default` rather than a nameless
 * file, so a process without an agent context still reads one predictable path.
 */
export function agentVariablesFileStem(agentId: string | undefined): string {
  const trimmed = agentId?.trim() ?? "";
  const sanitized = trimmed.replace(/[^A-Za-z0-9._-]/g, "_");
  return sanitized || DEFAULT_AGENT_FILE_STEM;
}

/**
 * Absolute path of one agent's variables file. Resolved on every call because
 * the harness root can move (`HARUYUKI_HOME`) between invocations in a process.
 */
export function getAgentVariablesPath(agentId: string | undefined): string {
  return appHomePath([
    VARIABLES_DIR,
    `${agentVariablesFileStem(agentId)}.json`,
  ]);
}

/**
 * Read one agent's declared variables.
 *
 * A missing file is the normal "nothing declared" case and yields `{}`.
 * Unreadable or malformed content — and individual entries whose name is not a
 * shell variable name or whose value is not a string — is logged and ignored
 * rather than thrown: a hand-written file must never break a shell invocation.
 */
export function loadVariables(
  agentId: string | undefined,
): Record<string, string> {
  const filePath = getAgentVariablesPath(agentId);
  if (!existsSync(filePath)) return {};

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    debugLog(LOG_PREFIX, `ignoring unreadable ${filePath}`, error);
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    debugLog(LOG_PREFIX, `ignoring invalid JSON in ${filePath}`, error);
    return {};
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    debugLog(LOG_PREFIX, `ignoring non-object variables file ${filePath}`);
    return {};
  }

  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (!VARIABLE_NAME_PATTERN.test(name)) {
      debugLog(
        LOG_PREFIX,
        `ignoring invalid variable name '${name}' in ${filePath}`,
      );
      continue;
    }
    if (typeof value !== "string") {
      debugLog(
        LOG_PREFIX,
        `ignoring non-string value for '${name}' in ${filePath}`,
      );
      continue;
    }
    variables[name] = value;
  }
  return variables;
}
