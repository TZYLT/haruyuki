/**
 * `$NAME` substitution for agent variables in shell tool arguments.
 *
 * Same shape as the secret path (`tools/secret-substitution.ts`) but a different
 * table: variables come from `utils/variables-store` and are injected only into
 * the child's environment, never merged with the vault. Callers merge
 * `{ ...variableEnv, ...secretEnv }` so a same-named secret wins, and only the
 * secret value enters the redaction set.
 */

import { loadVariables } from "@/utils/variables-store";

/**
 * `$NAME` and braced `${NAME}` references whose name is an uppercase shell
 * identifier. Identical to the secret pattern, so both tables understand the
 * same references; a lowercase `$name` is not a variable reference and stays
 * unexpanded.
 */
const VARIABLE_PATTERN = /\$(?:\{[#!]?)?([A-Z_][A-Z0-9_]*)/g;

/**
 * Agent scope for variable injection: the tool's explicit runtime scope wins,
 * otherwise the `AGENT_ID` that `getShellEnv()` already resolved (the live agent
 * context first, then the inherited environment). `undefined` means "no agent
 * scope", which `loadVariables` maps to the `default` file.
 */
export function resolveVariableAgentId(
  explicitAgentId: string | undefined,
  inheritedEnv: NodeJS.ProcessEnv,
): string | undefined {
  const explicit = explicitAgentId?.trim();
  if (explicit) return explicit;
  const inherited = inheritedEnv.AGENT_ID;
  return typeof inherited === "string" && inherited.trim()
    ? inherited.trim()
    : undefined;
}

/**
 * Every variable name the command references, deduplicated and in
 * first-appearance order. A command-argument array is scanned part by part.
 */
export function extractVariableNames(
  command: string | readonly string[],
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  const scan = (text: string): void => {
    for (const match of text.matchAll(VARIABLE_PATTERN)) {
      const name = match[1];
      if (name === undefined || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  };

  if (typeof command === "string") {
    scan(command);
    return names;
  }

  for (const part of command) {
    if (typeof part === "string") scan(part);
  }

  return names;
}

/**
 * The subset of the agent's declared variables that the command references, and
 * nothing else. Undeclared names stay out of the environment, so the shell
 * expands them to empty instead of the child inheriting an unrelated value.
 */
export function resolveVariableEnvFromCommand(
  command: string | readonly string[],
  agentId: string | undefined,
): Record<string, string> {
  const names = extractVariableNames(command);
  if (names.length === 0) return {};

  const declared = loadVariables(agentId);
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = declared[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
