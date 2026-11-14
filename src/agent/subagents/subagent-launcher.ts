// How a subagent child process is launched: the command/args to spawn, the
// working directory it runs in, and the environment it inherits (including the
// memory-subagent MEMORY_DIR wiring).
//
// Extracted from `manager.ts`. Pure resolution helpers — they depend only on
// lower-level backend/runtime/shell helpers and shared subagent types, never
// back on the subagent manager, so the graph stays acyclic.

import { homedir } from "node:os";
import { join } from "node:path";
import { type BackendMode, getLocalBackendStorageDir } from "@/backend";
import { getLocalBackendMemoryFilesystemRoot } from "@/backend/local/paths";
import { APP_BINARY_NAME } from "@/constants";
import { getMcpScopeAgentId } from "@/mcp-scope";
import {
  HARUYUKI_MOD_CAPABILITY_PROFILE_ENV,
  PROVIDERS_ONLY_MOD_CAPABILITY_PROFILE,
} from "@/mods/capabilities";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import {
  resolveEntryScriptPath,
  resolveHaruyukiInvocation,
} from "@/tools/impl/shell-env";
import {
  resolveSubagentDepth,
  SUBAGENT_DEPTH_ENV,
} from "@/tools/subagent-tool-policy";
import { APP_DIR_NAME, APP_SUBDIRS } from "@/utils/app-paths";
import {
  DREAM_RUN_ID_ENV,
  DREAM_TIER_ENV,
  PARENT_CONVERSATION_ENV,
  SUBAGENT_LAUNCH_ENV,
  SUBAGENT_LAUNCH_PROFILE_ENV,
  SUBAGENT_NAME_ENV,
  USAGE_RUN_ID_ENV,
  USAGE_SOURCE_ENV,
} from "@/utils/subagent-launch-marker";
import { TRANSCRIPT_ROOT_ENV } from "@/utils/transcript-paths";
import type { SubagentLaunchProfile, SubagentMemoryScope } from ".";
import { MEMORY_WORKER_SESSION_ENV } from "./memory-worker-session";

interface ResolveSubagentLauncherOptions {
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  execPath?: string;
  platform?: NodeJS.Platform;
  cwd?: string;
}

interface SubagentLauncher {
  command: string;
  args: string[];
}

export function resolveSubagentWorkingDirectory(
  env: NodeJS.ProcessEnv = process.env,
  fallbackCwd: string = getCurrentWorkingDirectory(),
  options: {
    subagentType?: string;
    launchProfile?: SubagentLaunchProfile;
    inheritedPrimaryRoot?: string | null;
    memoryScope?: SubagentMemoryScope;
  } = {},
): string {
  if (
    options.subagentType === "reflection" &&
    options.launchProfile === "memory-subagent" &&
    options.memoryScope
  ) {
    return env.USER_CWD || fallbackCwd;
  }

  if (
    options.subagentType !== "reflection" &&
    options.launchProfile === "memory-subagent" &&
    options.memoryScope?.primaryRoot
  ) {
    return options.memoryScope.primaryRoot;
  }

  const primaryRoot =
    options.memoryScope?.primaryRoot ?? options.inheritedPrimaryRoot;
  if (
    options.subagentType === "reflection" &&
    options.launchProfile === "memory-subagent" &&
    primaryRoot
  ) {
    return primaryRoot;
  }

  return env.USER_CWD || fallbackCwd;
}

export function resolveSubagentLauncher(
  cliArgs: string[],
  options: ResolveSubagentLauncherOptions = {},
): SubagentLauncher {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();

  const invocation = resolveHaruyukiInvocation(env, argv, execPath, cwd);
  if (invocation) {
    return {
      command: invocation.command,
      args: [...invocation.args, ...cliArgs],
    };
  }

  const currentScript = argv[1] || "";
  const resolvedCurrentScript = resolveEntryScriptPath(currentScript, cwd);

  // Preserve historical subagent behavior: any .ts entrypoint uses runtime binary.
  if (currentScript.endsWith(".ts")) {
    return {
      command: execPath,
      args: [resolvedCurrentScript, ...cliArgs],
    };
  }

  // Windows cannot reliably spawn bundled .js directly (EFTYPE/EINVAL).
  if (currentScript.endsWith(".js") && platform === "win32") {
    return {
      command: execPath,
      args: [resolvedCurrentScript, ...cliArgs],
    };
  }

  if (currentScript.endsWith(".js")) {
    return {
      command: resolvedCurrentScript,
      args: cliArgs,
    };
  }

  return {
    command: APP_BINARY_NAME,
    args: cliArgs,
  };
}

export interface ComposeSubagentChildEnvOptions {
  /** The env of the process spawning the subagent (parent). */
  parentProcessEnv: NodeJS.ProcessEnv;
  /** Active backend mode to force in the child CLI process. */
  backendMode?: BackendMode;
  /** Local backend flatfile root to forward when backendMode="local". */
  localBackendStorageDir?: string | null;
  /** Parent agent ID. When present, sets HARUYUKI_PARENT_AGENT_ID so prompts,
   * scripts, and the cross-agent guard can identify the immediate parent. */
  parentAgentId: string | undefined;
  parentConversationId?: string;
  /** Subagent config type, used for type-specific child process isolation. */
  subagentType?: string;
  /** The subagent config's declared launch profile. Subagents with the memory-subagent profile
   * operate on the parent's memory filesystem. */
  launchProfile: SubagentLaunchProfile | undefined;
  /** Primary memory root for the parent, used by the memory-subagent launch
   * profile to point the child at its parent's memfs repo. Null means memfs
   * disabled or unresolvable — child operates without a MEMORY_DIR. */
  inheritedPrimaryRoot: string | null;
  /** Optional exact memory scope for harness-created worktrees. */
  memoryScope?: SubagentMemoryScope;
  /** Forwarded API key to avoid per-subagent keychain lookups. */
  inheritedApiKey?: string | null;
  /** Forwarded base URL to avoid per-subagent settings lookups. */
  inheritedBaseUrl?: string | null;
  /** Authenticated Cloud user responsible for the parent turn. */
  /** Optional path to a transcript payload file, exposed to the child as
   * the TRANSCRIPT_PATH env var. Used by reflection subagents so the prompt
   * can reference `$TRANSCRIPT_PATH` (resolved via Bash) instead of
   * interpolating the absolute path. Unset → no TRANSCRIPT_PATH in child. */
  transcriptPath?: string | null;
  /** Name reserved in the parent process, only for a newly created agent. */
  subagentName?: string;
  /** Parent-process task ID used to isolate child background output files. */
  subagentId?: string;
  /**
   * Automated-usage tag for a harness-launched child (F-03 §5.16.2).
   *
   * Set **only** by the launch path that knows the run (reflection today), and
   * only for that spawn: the child writes its own ledger row from this tag.
   * Absent means "not an automated run", and a nested launch never inherits its
   * parent's tag — see the delete below.
   */
  usageSource?: string;
  /** The run the spend belongs to; written next to the source tag. */
  usageRunId?: string;
  /**
   * Tier of the dream turn being launched (F-06 W7).
   *
   * Set only for a `dream` automated run; together with `usageRunId` it becomes
   * the child's dream run context so `MemoryCommit` can prefix `dream(<tier>):`
   * and the review-mark tool can address this run. Cleared for nested launches
   * like the usage tag below.
   */
  dreamTier?: string;
}

function resolveMemorySubagentScratchpad(
  parentProcessEnv: NodeJS.ProcessEnv,
  subagentId?: string,
): string {
  const configuredScratchpad = parentProcessEnv.HARUYUKI_SCRATCHPAD;
  if (configuredScratchpad?.trim()) {
    return configuredScratchpad;
  }

  const configuredTranscriptRoot = parentProcessEnv[TRANSCRIPT_ROOT_ENV];
  const transcriptRoot =
    configuredTranscriptRoot?.trim() ||
    join(
      parentProcessEnv.HOME?.trim() || homedir(),
      APP_DIR_NAME,
      APP_SUBDIRS.transcripts,
    );
  const scope = subagentId
    ? encodeURIComponent(subagentId)
    : crypto.randomUUID();
  return join(transcriptRoot, "background", scope);
}

/**
 * Compose the env a subagent child process should be spawned with.
 *
 * The parent identity marker and filesystem pointer are intentionally
 * decoupled:
 *
 *   - HARUYUKI_PARENT_AGENT_ID identifies the immediate parent. Subagents never
 *     inherit a broad cross-agent memory-guard opt-out from the parent.
 *
 *   - HARUYUKI_MCP_AGENT_ID is the MCP *resource* scope, not the worker's
 *     identity: a subagent is a new agent with no MCP servers of its own, so it
 *     reads its parent's effective scope — the root agent's placement, which an
 *     intermediate child passes down unchanged. Memory-mode children (the
 *     memory-subagent launch profile) keep their own scope — they are confined
 *     to the parent's memory tree and must not gain its MCP credential surface.
 *
 *   - HARUYUKI_SUBAGENT_DEPTH is this child's nesting depth, its parent's plus
 *     one. It is what lets the child's own spawn be refused at the limit; see
 *     `@/tools/subagent-tool-policy`.
 *
 *   - MEMORY_DIR / LETTA_MEMORY_DIR are only overridden when the subagent
 *     declares the memory-subagent launch profile. Those subagents operate on
 *     the parent's memory as their working filesystem (reflection, memory,
 *     init). Other subagents keep whatever MEMORY_DIR they
 *     inherited from the parent process (usually unset).
 *
 * Pure function, no side effects — straightforward to unit-test.
 */
export function composeSubagentChildEnv(
  options: ComposeSubagentChildEnvOptions,
): NodeJS.ProcessEnv {
  const {
    parentProcessEnv,
    backendMode,
    localBackendStorageDir,
    parentAgentId,
    subagentType,
    launchProfile,
    inheritedPrimaryRoot,
    memoryScope,
    inheritedApiKey,
    inheritedBaseUrl,
    transcriptPath,
  } = options;

  const childEnv: NodeJS.ProcessEnv = {
    ...parentProcessEnv,
    ...(inheritedApiKey && { LETTA_API_KEY: inheritedApiKey }),
    ...(inheritedBaseUrl && { LETTA_BASE_URL: inheritedBaseUrl }),
    HARUYUKI_CODE_AGENT_ROLE: "subagent",
    [MEMORY_WORKER_SESSION_ENV]: subagentType === "memory" ? "1" : undefined,
    [SUBAGENT_LAUNCH_ENV]: "1",
    [SUBAGENT_LAUNCH_PROFILE_ENV]: launchProfile ?? "default",
    ...((subagentType === "reflection" || subagentType === "memory") && {
      [HARUYUKI_MOD_CAPABILITY_PROFILE_ENV]:
        PROVIDERS_ONLY_MOD_CAPABILITY_PROFILE,
    }),
    // Replace inherited parent addresses even when the new scope is unknown.
    HARUYUKI_PARENT_AGENT_ID: parentAgentId,
    [PARENT_CONVERSATION_ENV]: options.parentConversationId,
    ...(transcriptPath && { TRANSCRIPT_PATH: transcriptPath }),
  };

  // Nesting depth travels with the child, because the spawn-time tool gating in
  // `@/tools/subagent-tool-policy` runs in the *child* process. Depth is not an
  // identity: memory-subagent workers are nested children too and get the same
  // increment. A launch with no parent agent has nothing to count from, so it
  // writes no depth at all rather than resetting one.
  if (parentAgentId) {
    childEnv[SUBAGENT_DEPTH_ENV] = String(
      resolveSubagentDepth(parentProcessEnv) + 1,
    );
  }

  // A nested launch must never reuse its parent's assigned creation name.
  delete childEnv[SUBAGENT_NAME_ENV];
  if (options.subagentName) childEnv[SUBAGENT_NAME_ENV] = options.subagentName;

  // Same rule for the automated-usage tag: it describes *this* spawn, so an
  // inherited value would make a reflection's own worker report reflection
  // spend it never did. Cleared unconditionally, then set only when asked.
  delete childEnv[USAGE_SOURCE_ENV];
  delete childEnv[USAGE_RUN_ID_ENV];
  const usageSource = options.usageSource?.trim();
  if (usageSource) childEnv[USAGE_SOURCE_ENV] = usageSource;
  const usageRunId = options.usageRunId?.trim();
  if (usageRunId) childEnv[USAGE_RUN_ID_ENV] = usageRunId;

  // Dream context travels with the child for the same reason: the parent owns
  // the tier and the run id, but the child is a separate process. Cleared
  // unconditionally so a nested launch starts without one, then set only for a
  // dream automated run.
  delete childEnv[DREAM_TIER_ENV];
  delete childEnv[DREAM_RUN_ID_ENV];
  if (usageSource === "dream" && usageRunId) {
    childEnv[DREAM_RUN_ID_ENV] = usageRunId;
    const dreamTier = options.dreamTier?.trim();
    if (dreamTier) childEnv[DREAM_TIER_ENV] = dreamTier;
  }

  if (backendMode === "local") {
    childEnv.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL = "1";
    if (localBackendStorageDir) {
      childEnv.LETTA_LOCAL_BACKEND_DIR = localBackendStorageDir;
    }
  } else if (backendMode === "api") {
    childEnv.HARUYUKI_LOCAL_BACKEND_EXPERIMENTAL = "0";
  }

  // Only subagents with the memory-subagent profile get MEMORY_DIR pointed at the parent. Other
  // subagents either have their own memfs (if memfs-enabled) or no MEMORY_DIR
  // at all — their tools will surface resolution errors appropriately.
  if (launchProfile === "memory-subagent") {
    childEnv.HARUYUKI_SCRATCHPAD = resolveMemorySubagentScratchpad(
      parentProcessEnv,
      options.subagentId,
    );
    const primaryRoot = memoryScope?.primaryRoot ?? inheritedPrimaryRoot;
    if (primaryRoot) {
      childEnv.MEMORY_DIR = primaryRoot;
      childEnv.LETTA_MEMORY_DIR = primaryRoot;
    } else {
      delete childEnv.MEMORY_DIR;
      delete childEnv.LETTA_MEMORY_DIR;
    }
  }

  // MCP scope is inherited, worker identity is not. Only a real subagent child
  // (never the spawning process itself) may read the parent's MCP placement,
  // and memory-mode children are excluded from that trust boundary: they run
  // confined against the parent's memory tree, so the parent's MCP servers and
  // the credentials behind them stay out of reach.
  //
  // The scope is the parent's *effective* scope, not its raw agent id: an
  // intermediate child has no MCP servers of its own, so a grandchild must keep
  // reading the root's placement.
  delete childEnv.HARUYUKI_MCP_AGENT_ID;
  if (
    childEnv.HARUYUKI_CODE_AGENT_ROLE === "subagent" &&
    parentAgentId &&
    launchProfile !== "memory-subagent"
  ) {
    childEnv.HARUYUKI_MCP_AGENT_ID = getMcpScopeAgentId(
      parentAgentId,
      parentProcessEnv,
    );
  }

  return childEnv;
}

export function shouldLaunchThroughListener(options: {
  launchProfile?: string;
  computer?: string;
  ephemeral?: boolean;
}): boolean {
  if (options.ephemeral) {
    if (options.computer)
      throw new Error(
        "Ephemeral conversations cannot be routed to a Cloud computer",
      );
    return false;
  }
  // Memory workers need whole-process confinement for Edit/Write as well as
  // Bash. A listener can execute ordinary children, but cannot host that boundary.
  // They remain one-shot workers, not resumable or addressable listener sessions.
  if (options.launchProfile === "memory-subagent") {
    if (options.computer)
      throw new Error(
        "Memory subagents must run in their confined local process, not through a computer listener",
      );
    return false;
  }
  // An explicit `--computer` route is the only way to a listener: the ambient
  // `HARUYUKI_RUNTIME_LISTENER_CONNECTION_ID` route existed for Cloud relay
  // sandboxes, which no longer exist here.
  return Boolean(options.computer);
}

export function resolveSubagentInheritedPrimaryRoot(options: {
  backendMode: BackendMode;
  parentAgentId: string | undefined;
  inheritedPrimaryRoot: string | null;
  localBackendStorageDir?: string | null;
}): string | null {
  if (options.backendMode === "local" && options.parentAgentId) {
    return getLocalBackendMemoryFilesystemRoot(
      options.parentAgentId,
      options.localBackendStorageDir ?? getLocalBackendStorageDir(),
    );
  }
  return options.inheritedPrimaryRoot;
}
