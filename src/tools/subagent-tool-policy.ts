/**
 * Depth policy for subagent spawning (D-07a / U-21).
 *
 * The harness allows one level of nesting: the root agent (depth 0) may spawn a
 * subagent (depth 1), and that subagent may spawn a grandchild (depth 2) — but a
 * grandchild may not spawn. Depth travels with the child process in
 * `HARUYUKI_SUBAGENT_DEPTH`; every decision below is a pure function of it, so a
 * spawn's gating is testable without a process, a registry, or a config file.
 *
 * `Task` is the built-in spawning tool and `Agent` its upstream spelling in
 * permission rules and `--disallowedTools`: both are gated together, because
 * denying one and not the other is the failure this module exists to prevent.
 */

/** Env var carrying a process's own nesting depth (absent means root, 0). */
export const SUBAGENT_DEPTH_ENV = "HARUYUKI_SUBAGENT_DEPTH";

/** depth 0 = root agent, 1 = subagent, 2 = grandchild (may not spawn). */
export const MAX_SUBAGENT_DEPTH = 2;

/** Names of the tool that spawns subagents, in both libraries' spellings. */
export const SUBAGENT_SPAWN_TOOL_NAMES: readonly string[] = ["Task", "Agent"];

/** Whether an agent at `depth` may still spawn. The limit is inclusive here. */
export function canSpawnSubagentsAtDepth(depth: number): boolean {
  return depth < MAX_SUBAGENT_DEPTH;
}

/**
 * A process's nesting depth from its environment.
 *
 * Anything unreadable — missing, non-numeric, negative, fractional — is the
 * root. That is intentional: a root process carries no marker at all, so
 * treating an unknown value as "at the limit" would disable spawning for every
 * root agent.
 */
export function resolveSubagentDepth(
  env: NodeJS.ProcessEnv | undefined,
): number {
  const raw = env?.[SUBAGENT_DEPTH_ENV]?.trim();
  if (!raw) return 0;
  const depth = Number(raw);
  return Number.isSafeInteger(depth) && depth >= 0 ? depth : 0;
}

/**
 * Drop the spawning tool from an explicit tool list at the limit. Order and the
 * rest of the membership are preserved: the caller's list is a user-visible
 * scope, not a set.
 */
export function filterSubagentToolNames(
  names: string[],
  depth: number,
): string[] {
  if (canSpawnSubagentsAtDepth(depth)) return [...names];
  return names.filter((name) => !SUBAGENT_SPAWN_TOOL_NAMES.includes(name));
}

/**
 * Append the "you may not spawn" instruction to a child's task prompt at the
 * limit. The tool flags already make the tool unreachable; this keeps the model
 * from spending a turn finding that out, and is the only part of the policy a
 * forked conversation — which keeps the parent's system prompt — can see.
 */
export function withSubagentDepthNotice(prompt: string, depth: number): string {
  if (canSpawnSubagentsAtDepth(depth)) return prompt;
  return [
    prompt,
    "",
    `You cannot spawn subagents: this session is already at the maximum nesting depth (${depth}).`,
    "Do not call the Task tool — complete the work yourself and report the result.",
  ].join("\n");
}

/** Inputs of one child's tool gating, all already resolved by the caller. */
export interface SubagentToolPolicyArgsInput {
  /** The subagent config's declared allowlist, or `"all"`. */
  allowedTools: string[] | "all";
  /** Tools the caller adds on top of the configured list. */
  extraTools?: string[];
  /** Names the parent process already denies; they are inherited unchanged. */
  parentDisallowedTools: string[];
  /** The depth the child will run at, i.e. its parent's depth plus one. */
  childDepth: number;
}

/**
 * Build one child's `--tools` / `--disallowedTools` fragments.
 *
 * `--tools` is an allowlist, so at the limit the spawning tool is filtered out.
 * `allowedTools: "all"` has no list to narrow — the child gets the default full
 * toolset — so the same intent becomes a denial, merged with the parent's
 * denials and deduped. An empty configured list does not become a scope on the
 * strength of caller extras alone; that rule predates this module.
 */
export function buildSubagentToolPolicyArgs(
  input: SubagentToolPolicyArgsInput,
): string[] {
  const configured = input.allowedTools === "all" ? [] : input.allowedTools;
  const scoped =
    configured.length === 0
      ? []
      : filterSubagentToolNames(
          [...new Set([...configured, ...(input.extraTools ?? [])])],
          input.childDepth,
        );
  const spawnDenied =
    input.allowedTools === "all" && !canSpawnSubagentsAtDepth(input.childDepth)
      ? SUBAGENT_SPAWN_TOOL_NAMES
      : [];
  const disallowed = [
    ...new Set([...input.parentDisallowedTools, ...spawnDenied]),
  ];
  const args: string[] = [];
  if (disallowed.length > 0) {
    args.push("--disallowedTools", disallowed.join(","));
  }
  if (scoped.length > 0) args.push("--tools", scoped.join(","));
  return args;
}

/** Subagent-config fields the harness-tool policy reads. */
export interface SubagentHarnessToolConfig {
  /** The config's declared tool allowlist, or `"all"`. */
  allowedTools: string[] | "all";
  /** `"memory-subagent"` workers are confined and get no harness tools. */
  launchProfile: string;
}

/**
 * Harness tools added on top of a child's configured tool list.
 *
 * `SendAgentMessage` lets a delegated child reach its parent; `Agent` — the
 * model-facing spelling of the spawning tool, listed as `Task` in
 * `SUBAGENT_SPAWN_TOOL_NAMES` — lets a full-capability child launch one more
 * layer while the depth allows. Memory-profile workers (reflection, memory,
 * init) get neither: they maintain the parent's memory in a confined process
 * and must not message or launch agents. `Agent` is only added for full
 * capability, so a restricted type cannot escape its tool list by launching a
 * general-purpose child. Configs with `allowedTools: "all"` (fork) receive no
 * `--tools` list at all; their child tool policy filters `Agent` instead.
 *
 * `childDepth` defaults to this process's own marker plus one. A caller that
 * resolves depth from the runtime execution settings — a listener-hosted turn —
 * must pass it explicitly, because the env marker is not authoritative there.
 */
export function resolveSubagentHarnessTools(
  type: string,
  config: SubagentHarnessToolConfig,
  childDepth = resolveSubagentDepth(process.env) + 1,
): string[] {
  if (config.launchProfile === "memory-subagent") return [];
  const fullCapability =
    type === "general-purpose" || config.allowedTools === "all";
  return fullCapability && canSpawnSubagentsAtDepth(childDepth)
    ? ["SendAgentMessage", "Agent"]
    : ["SendAgentMessage"];
}
