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
 * Environment names a variable may not declare.
 *
 * A variable is injected into the child's environment *after* the base shell
 * env (`tools/impl/bash.ts` builds `{ ...baseShellEnv, ...injectedEnv }`), so a
 * declared name silently replaces the harness-provided one. `PATH` is the one
 * that matters: replacing it retargets every executable the command resolves
 * (`bash` itself runs with `process.env`, but `git`, `node`, `rg` and every
 * other child come from `PATH`), so a variables file could point them at
 * attacker-chosen binaries. The rest are the same class — each redirects what
 * the interpreter or loader executes rather than carrying data:
 *
 * - `PATH`, `PATHEXT`, `COMSPEC`, `SHELL`: command resolution and interpreter
 * - `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`,
 *   `DYLD_LIBRARY_PATH`: code injected into any dynamically linked child
 * - `NODE_OPTIONS`, `BUN_INSTALL`, `BUN_OPTIONS`: flags the runtime applies to
 *   itself, including `--require`, so they are code injection too
 * - `PWD`, `OLDPWD`, `USER_CWD`, `HOME`, `USERPROFILE`, `HARUYUKI_HOME`: the
 *   directory the command runs in and the harness root it reads
 * - `AGENT_ID`, `HARUYUKI_PARENT_AGENT_ID`, `HARUYUKI_CODE_AGENT_ROLE`,
 *   `HARUYUKI_SUBAGENT_DEPTH`: agent identity and nesting depth, which the
 *   cross-agent guard and the spawn gate trust
 * - `HARUYUKI_DISABLE_EXTENSIONS`, `HARUYUKI_FS_SANDBOX`,
 *   `LETTA_SANDBOX`: the harness's own switches, which a turn must not flip
 *   for the processes it spawns
 *
 * A legitimate variable carries data for a command (`$MY_TOKEN`, `$REGION`);
 * none of these do, and the shell reads them from the harness on its own.
 */
const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SHELL",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "BUN_INSTALL",
  "BUN_OPTIONS",
  "PWD",
  "OLDPWD",
  "USER_CWD",
  "HOME",
  "USERPROFILE",
  "HARUYUKI_HOME",
  "AGENT_ID",
  "HARUYUKI_PARENT_AGENT_ID",
  "HARUYUKI_CODE_AGENT_ROLE",
  "HARUYUKI_SUBAGENT_DEPTH",
  "HARUYUKI_DISABLE_EXTENSIONS",
  "HARUYUKI_FS_SANDBOX",
  "LETTA_SANDBOX",
]);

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
 * shell variable name, whose name is a reserved environment variable, or whose
 * value is not a string — is logged and ignored rather than thrown: a
 * hand-written file must never break a shell invocation.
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
    if (RESERVED_ENV_NAMES.has(name)) {
      // Ignored rather than thrown: a hand-written file must never break a
      // shell invocation, and silently dropping the entry is exactly what
      // happens for any other unusable entry. The shell keeps the harness's
      // own value, which is the only safe outcome for these names.
      debugLog(
        LOG_PREFIX,
        `ignoring reserved variable name '${name}' in ${filePath}`,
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
