// src/permissions/checker.ts
// Main permission checking logic

import { getCurrentAgentId } from "@/agent/context";
import { resolveUnattendedApproval } from "@/cron/unattended-approval";
import { runPermissionRequestHooks } from "@/hooks";
import {
  checkModPermissions,
  getAvailableModPermissionsRegistry,
  type ModPermissionDefinition,
} from "@/mods/permission-registry";
import {
  getAvailableModToolsRegistry,
  type ModToolDefinition,
  modToolApprovalPolicy,
} from "@/mods/tool-registry";
import type { ModContext } from "@/mods/types";
import { getRuntimeContext } from "@/runtime-context";
import type { PermissionModeState } from "@/tools/permission-mode-state";
import {
  getAllowedShellPathRoots,
  isWithinAllowedDirectories,
} from "./allowed-paths";
import {
  canonicalToolName,
  isShellToolName,
  toolNameForPermissionCheck,
} from "./canonical";
import { cliPermissions } from "./cli-permissions-instance";
import { evaluateCrossAgentGuard, extractFilePath } from "./cross-agent-guard";
import { DREAM_AUTO_ALLOW_TOOL_NAMES, isDreamRun } from "./dream-run-guard";
import { expandPathArgs, redactPathSecrets } from "./file-path-args";
import {
  type MatcherOptions,
  matchesBashPattern,
  matchesFilePattern,
  matchesToolPattern,
} from "./matcher";
import { isOwnMemoryWrite } from "./memory-write-allowance";
import { permissionMode } from "./mode";
import { QUEUE_WRITE_TOOL_REASONS } from "./queue-write-auto-allow";
import { isMemoryDirCommand, isReadOnlyShellCommand } from "./read-only-shell";
import { checkMemoryWriteBlock } from "./reflection-write-guard";
import { sessionPermissions } from "./session";
import type {
  PermissionCheckResult,
  PermissionCheckTrace,
  PermissionDecision,
  PermissionEngine,
  PermissionRules,
  PermissionTraceEvent,
} from "./types";
import { evaluateWorkspaceSandboxGuard } from "./workspace-sandbox";

/**
 * Tools that don't require approval within working directory
 */
const WORKING_DIRECTORY_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "ListDir",
  "ViewImage",
  "ReadLSP",
];
const FILE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "ListDir"];

type ToolArgs = Record<string, unknown>;

interface ModPermissionCheckOptions {
  conversationId?: string | null;
  modContext?: ModContext | null;
  phase?: "approval" | "execution";
  toolCallId?: string | null;
}

function envFlagEnabled(name: string): boolean {
  const value = process.env[name];
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true";
}

function isPermissionsV2Enabled(): boolean {
  const value = process.env.HARUYUKI_PERMISSIONS_V2;
  if (!value) return true;
  return !(value === "0" || value.toLowerCase() === "false");
}

function shouldAttachTrace(result: PermissionCheckResult): boolean {
  if (envFlagEnabled("HARUYUKI_PERMISSION_TRACE_ALL")) {
    return true;
  }
  if (!envFlagEnabled("HARUYUKI_PERMISSION_TRACE")) {
    return false;
  }
  return (
    result.decision === "ask" ||
    result.decision === "alwaysAsk" ||
    result.decision === "deny"
  );
}

/**
 * Check permission for a tool execution.
 *
 * Decision logic:
 * 0. Cross-agent guard (enabled by default and unbypassable when enabled) →
 *    DENY any in-process file-tool call targeting another agent's memory dir
 *    unless it targets the current agent, targets an explicit parent agent for
 *    a subagent process, or the parent process passed --disable-memory-guard.
 * 1. Check deny rules from settings (first match wins) → DENY
 * 2. Check CLI disallowedTools (--disallowedTools flag) → DENY
 * 3. Check alwaysAsk rules and mod tool alwaysAsk policy → ALWAYS_ASK
 * 4. Check permission mode (--permission-mode flag) → ALLOW or DENY
 * 5. Check CLI allowedTools (--allowedTools flag) → ALLOW
 * 6. For Read/Glob/Grep within working directory → ALLOW
 * 7. Check session allow rules (first match wins) → ALLOW
 * 8. Check allow rules from settings (first match wins) → ALLOW
 * 9. Check ask rules from settings (first match wins) → ASK
 * 10. Fall back to default behavior for tool → ASK or ALLOW
 *
 * @param toolName - Name of the tool (e.g., "Read", "Bash", "Write")
 * @param toolArgs - Tool arguments (contains file paths, commands, etc.)
 * @param permissions - Loaded permission rules
 * @param workingDirectory - Current working directory
 */
export function checkPermission(
  toolName: string,
  toolArgs: ToolArgs,
  permissions: PermissionRules,
  workingDirectory: string = process.cwd(),
  modeState?: PermissionModeState,
  agentId?: string,
  modTools: Map<string, ModToolDefinition> = getAvailableModToolsRegistry(),
): PermissionCheckResult {
  // Expand once: the sandbox, both guards, the matcher and the tool judge one path.
  return checkPermissionExpanded(
    toolName,
    expandPathArgs(toolName, toolArgs, workingDirectory),
    permissions,
    workingDirectory,
    modeState,
    agentId,
    modTools,
  );
}

/** `checkPermission` for a caller that already expanded the arguments (A-02/D20). */
function checkPermissionExpanded(
  toolName: string,
  expandedArgs: ToolArgs,
  permissions: PermissionRules,
  workingDirectory: string,
  modeState: PermissionModeState | undefined,
  agentId: string | undefined,
  modTools: Map<string, ModToolDefinition>,
): PermissionCheckResult {
  const engine: PermissionEngine = isPermissionsV2Enabled() ? "v2" : "v1";
  const primary = checkPermissionForEngine(
    engine,
    toolName,
    expandedArgs,
    permissions,
    workingDirectory,
    modeState,
    agentId,
    modTools,
  );

  let result: PermissionCheckResult = primary.result;
  const includeTrace = shouldAttachTrace(primary.result);
  if (includeTrace) {
    result = {
      ...result,
      trace: primary.trace,
    };
    const tracePayload = JSON.stringify({
      toolName,
      engine,
      decision: primary.result.decision,
      matchedRule: primary.result.matchedRule,
      query: primary.trace.query,
      events: primary.trace.events,
    });
    // A `$VAR` argument can expand to a credential; mask it before stderr.
    console.error(`[permissions] trace ${redactPathSecrets(tracePayload)}`);
  }

  if (envFlagEnabled("HARUYUKI_PERMISSIONS_DUAL_EVAL")) {
    const shadowEngine: PermissionEngine = engine === "v2" ? "v1" : "v2";
    const shadow = checkPermissionForEngine(
      shadowEngine,
      toolName,
      expandedArgs,
      permissions,
      workingDirectory,
      modeState,
      agentId,
      modTools,
    );

    const mismatch =
      primary.result.decision !== shadow.result.decision ||
      primary.result.matchedRule !== shadow.result.matchedRule;

    if (mismatch) {
      console.error(
        `[permissions] dual-eval mismatch ${JSON.stringify({
          toolName,
          primary: {
            engine,
            decision: primary.result.decision,
            matchedRule: primary.result.matchedRule,
          },
          shadow: {
            engine: shadowEngine,
            decision: shadow.result.decision,
            matchedRule: shadow.result.matchedRule,
          },
        })}`,
      );
    }

    if (includeTrace && result.trace) {
      result.trace = {
        ...result.trace,
        shadow: {
          engine: shadowEngine,
          decision: shadow.result.decision,
          matchedRule: shadow.result.matchedRule,
        },
      };
    }
  }

  // Unattended scheduled runs deny every human prompt instead of queueing one
  // (F-05 Q-51). Denying here — after both engines and the dual-eval comparison
  // — keeps the listener and the TUI on one rule and means no approval object is
  // ever built. `unattended` is only set by the task runner for the duration of
  // one scheduled run, so an ordinary session is unaffected. The rule itself is
  // the pure shared module, so `permissions/` imports no scheduler code
  // (F-05 M2 F14).
  if (
    modeState?.unattended &&
    (result.decision === "ask" || result.decision === "alwaysAsk")
  ) {
    const unattended = resolveUnattendedApproval(result.decision);
    result = {
      ...result,
      decision: unattended.decision,
      reason: unattended.reason ?? "unattended",
    };
  }

  return result;
}

function createTrace(
  engine: PermissionEngine,
  toolName: string,
  canonicalTool: string,
  query: string,
): PermissionCheckTrace {
  return {
    engine,
    toolName,
    canonicalToolName: canonicalTool,
    query,
    events: [],
  };
}

function traceEvent(
  trace: PermissionCheckTrace,
  stage: string,
  message?: string,
  pattern?: string,
  matched?: boolean,
): void {
  const event: PermissionTraceEvent = { stage };
  if (message) event.message = message;
  if (pattern) event.pattern = pattern;
  if (matched !== undefined) event.matched = matched;
  trace.events.push(event);
}

function checkPermissionForEngine(
  engine: PermissionEngine,
  toolName: string,
  toolArgs: ToolArgs,
  permissions: PermissionRules,
  workingDirectory: string,
  modeState?: PermissionModeState,
  agentId?: string,
  modTools: Map<string, ModToolDefinition> = getAvailableModToolsRegistry(),
): { result: PermissionCheckResult; trace: PermissionCheckTrace } {
  const permissionToolName = toolNameForPermissionCheck(toolName, toolArgs);
  const canonicalTool = canonicalToolName(permissionToolName);
  const queryTool = engine === "v2" ? canonicalTool : permissionToolName;
  const query = buildPermissionQuery(queryTool, toolArgs);
  const originalQueryTool =
    engine === "v2" ? canonicalToolName(toolName) : toolName;
  const originalQuery =
    permissionToolName === toolName
      ? query
      : buildPermissionQuery(originalQueryTool, toolArgs);
  const matchesRule = (pattern: string, includeOriginal = false): boolean =>
    matchesPattern(
      permissionToolName,
      query,
      pattern,
      workingDirectory,
      engine,
    ) ||
    (includeOriginal &&
      permissionToolName !== toolName &&
      matchesPattern(
        toolName,
        originalQuery,
        pattern,
        workingDirectory,
        engine,
      ));
  const trace = createTrace(engine, toolName, canonicalTool, query);
  const sessionRules = sessionPermissions.getRules();

  const workspaceGuardResult = evaluateWorkspaceSandboxGuard(
    permissionToolName,
    toolArgs,
    workingDirectory,
    getRuntimeContext()?.workspaceSandbox,
  );
  if (workspaceGuardResult) {
    traceEvent(trace, "workspace-sandbox", workspaceGuardResult.reason);
    return {
      result: {
        decision: "deny",
        matchedRule: workspaceGuardResult.matchedRule,
        reason: workspaceGuardResult.reason,
      },
      trace,
    };
  }

  // Cross-agent guard — when enabled, denies any tool call targeting another
  // agent's memory unless that agent is in the allowed set. Unbypassable by
  // any mode, rule, or flag.
  const guardResult = evaluateCrossAgentGuard(
    permissionToolName,
    toolArgs,
    workingDirectory,
    { currentAgentId: agentId },
  );
  if (guardResult) {
    traceEvent(trace, "cross-agent-guard", guardResult.reason);
    return {
      result: {
        decision: "deny",
        matchedRule: guardResult.matchedRule,
        reason: guardResult.reason,
      },
      trace,
    };
  }

  // Single-writer guard: while a reflection run (in-process) or a live dream
  // run (own process) owns this agent's memory repository, the parent's
  // file-write tools are rejected. Deliberately *before* deny rules, mode
  // overrides and the own-memory allowance: neither a permission mode nor an
  // allow rule may bypass the contract (§5.7.5, F-06 R-5.1.4). Reads and Bash
  // are never blocked (§5.7.3).
  const memoryWriteBlock = checkMemoryWriteBlock({
    toolName: permissionToolName,
    toolArgs,
    agentId: agentId ?? null,
    workingDirectory,
  });
  if (memoryWriteBlock) {
    traceEvent(trace, memoryWriteBlock.trace, memoryWriteBlock.matchedRule);
    return {
      result: {
        decision: "deny",
        matchedRule: memoryWriteBlock.matchedRule,
        reason: memoryWriteBlock.message,
      },
      trace,
    };
  }

  if (permissions.deny) {
    for (const pattern of permissions.deny) {
      const matched = matchesRule(pattern, true);
      traceEvent(trace, "deny-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "deny",
            matchedRule: pattern,
            reason: "Matched deny rule",
          },
          trace,
        };
      }
    }
  }

  const disallowedTools = cliPermissions.getDisallowedTools();
  for (const pattern of disallowedTools) {
    const matched = matchesRule(pattern, true);
    traceEvent(trace, "cli-disallow-rule", undefined, pattern, matched);
    if (matched) {
      return {
        result: {
          decision: "deny",
          matchedRule: `${pattern} (CLI)`,
          reason: "Matched --disallowedTools flag",
        },
        trace,
      };
    }
  }

  if (sessionRules.alwaysAsk) {
    for (const pattern of sessionRules.alwaysAsk) {
      const matched = matchesRule(pattern, true);
      traceEvent(trace, "session-always-ask-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "alwaysAsk",
            matchedRule: `${pattern} (session)`,
            reason: "Matched alwaysAsk rule",
          },
          trace,
        };
      }
    }
  }

  if (permissions.alwaysAsk) {
    for (const pattern of permissions.alwaysAsk) {
      const matched = matchesRule(pattern, true);
      traceEvent(trace, "always-ask-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "alwaysAsk",
            matchedRule: pattern,
            reason: "Matched alwaysAsk rule",
          },
          trace,
        };
      }
    }
  }

  if (modToolApprovalPolicy(toolName, modTools) === "alwaysAsk") {
    traceEvent(
      trace,
      "mod-tool-always-ask",
      "Mod tool requires explicit approval",
    );
    return {
      result: {
        decision: "alwaysAsk",
        matchedRule: `mod tool:${toolName}`,
        reason: "Mod tool requires explicit approval",
      },
      trace,
    };
  }

  // Use the scoped permission mode state when available (listener/remote mode),
  // otherwise fall back to the global singleton (local/CLI mode).
  const effectiveMode = modeState?.mode ?? permissionMode.getMode();
  const modeOverride = permissionMode.checkModeOverride(
    permissionToolName,
    effectiveMode,
  );
  if (modeOverride) {
    const reason = `Permission mode: ${effectiveMode}`;
    traceEvent(trace, "mode-override", reason);
    return {
      result: {
        decision: modeOverride.decision,
        matchedRule: `${effectiveMode} mode`,
        reason,
      },
      trace,
    };
  }

  const allowedTools = cliPermissions.getAllowedTools();
  for (const pattern of allowedTools) {
    const matched = matchesRule(pattern);
    traceEvent(trace, "cli-allow-rule", undefined, pattern, matched);
    if (matched) {
      return {
        result: {
          decision: "allow",
          matchedRule: `${pattern} (CLI)`,
          reason: "Matched --allowedTools flag",
        },
        trace,
      };
    }
  }

  // Strict mode skips all auto-allow paths; every tool goes through the
  // approval callback (or defaults to "ask" if no callback is registered).
  const isStrictMode = effectiveMode === "strict";

  // A dream run is unattended: an "ask" is a denial, so the tools its run
  // conversation declared are allowed by that same run context (F-06 Q-53).
  // Deny rules, CLI disallows and alwaysAsk rules were applied above, so an
  // explicit rule still wins over this allowance; strict mode skips it too.
  // `dreamRun` comes from the conversation's `origin: "dream"` record
  // (`tools/toolset.ts`), not from a global setting.
  if (
    !isStrictMode &&
    isDreamRun() &&
    DREAM_AUTO_ALLOW_TOOL_NAMES.has(permissionToolName)
  ) {
    traceEvent(trace, "dream-run-auto-allow", "Dream run tool");
    return {
      result: {
        decision: "allow",
        matchedRule: "dream run",
        reason: "Dream run tool",
      },
      trace,
    };
  }

  // A queue-write tool only appends a bounded note under the harness home; it
  // cannot run a tool or start the recipient's turn, so an unanswerable "ask"
  // in a dream run or subagent should not block it (F-06 §2.4, D-06a/U-22).
  // Rules and guards above win, and strict mode skips this entire class.
  const queueWriteReason = isStrictMode
    ? undefined
    : QUEUE_WRITE_TOOL_REASONS[permissionToolName];
  if (queueWriteReason) {
    traceEvent(trace, "queue-write-auto-allow", queueWriteReason);
    return { result: { decision: "allow", reason: queueWriteReason }, trace };
  }

  if (toolName === "Skill" && !isStrictMode) {
    traceEvent(trace, "skill-auto-allow", "Skill tool is always allowed");
    return {
      result: {
        decision: "allow",
        reason: "Skill tool is always allowed (read-only)",
      },
      trace,
    };
  }

  if (!isStrictMode && isShellToolName(canonicalTool)) {
    const shellCommand = extractShellCommand(toolArgs);
    if (
      shellCommand &&
      isReadOnlyShellCommand(shellCommand, {
        allowedPathRoots: getAllowedShellPathRoots(
          permissions,
          workingDirectory,
        ),
      })
    ) {
      traceEvent(trace, "readonly-shell-auto-allow", "Read-only shell command");
      return {
        result: {
          decision: "allow",
          reason: "Read-only shell command",
        },
        trace,
      };
    }
    if (shellCommand) {
      try {
        const resolvedAgentId = agentId ?? getCurrentAgentId();
        if (isMemoryDirCommand(shellCommand, resolvedAgentId)) {
          traceEvent(
            trace,
            "memory-dir-auto-allow",
            "Agent memory directory operation",
          );
          return {
            result: {
              decision: "allow",
              reason: "Agent memory directory operation",
            },
            trace,
          };
        }
      } catch {
        traceEvent(trace, "memory-dir-check", "No agent context; skipped");
      }
    }
  }

  // File-tool counterpart of the memory-dir shell allowance above.
  if (
    !isStrictMode &&
    isOwnMemoryWrite(canonicalTool, toolArgs, workingDirectory, agentId)
  ) {
    traceEvent(
      trace,
      "memory-dir-auto-allow",
      "Agent memory directory operation",
    );
    return {
      result: {
        decision: "allow",
        reason: "Agent memory directory operation",
      },
      trace,
    };
  }

  if (!isStrictMode && WORKING_DIRECTORY_TOOLS.includes(queryTool)) {
    const filePath = extractFilePath(toolArgs);
    if (
      filePath &&
      isWithinAllowedDirectories(filePath, permissions, workingDirectory)
    ) {
      traceEvent(
        trace,
        "working-directory-auto-allow",
        `Allowed path: ${filePath}`,
      );
      return {
        result: {
          decision: "allow",
          reason: "Within working directory",
        },
        trace,
      };
    }
  }

  if (sessionRules.allow) {
    for (const pattern of sessionRules.allow) {
      const matched = matchesRule(pattern);
      traceEvent(trace, "session-allow-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "allow",
            matchedRule: `${pattern} (session)`,
            reason: "Matched session allow rule",
          },
          trace,
        };
      }
    }
  }

  if (permissions.allow) {
    for (const pattern of permissions.allow) {
      const matched = matchesRule(pattern);
      traceEvent(trace, "allow-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "allow",
            matchedRule: pattern,
            reason: "Matched allow rule",
          },
          trace,
        };
      }
    }
  }

  if (permissions.ask) {
    for (const pattern of permissions.ask) {
      const matched = matchesRule(pattern, true);
      traceEvent(trace, "ask-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "ask",
            matchedRule: pattern,
            reason: "Matched ask rule",
          },
          trace,
        };
      }
    }
  }

  const defaultDecision = getDefaultDecision(
    permissionToolName,
    toolArgs,
    modTools,
    effectiveMode,
  );
  traceEvent(trace, "default-decision", `Default: ${defaultDecision}`);
  return {
    result: {
      decision: defaultDecision,
      reason: "Default behavior for tool",
    },
    trace,
  };
}

/**
 * Build permission query string for a tool execution
 */
function buildPermissionQuery(toolName: string, toolArgs: ToolArgs): string {
  switch (toolName) {
    // File tools: "ToolName(path/to/file)"
    case "Read":
    case "Write":
    case "Edit":
    case "Glob":
    case "Grep":
    case "ListDir": {
      const filePath = extractFilePath(toolArgs);
      return filePath ? `${toolName}(${filePath})` : toolName;
    }

    case "Bash":
    case "exec_command": {
      // Both shell tools: "Bash(command with args)"
      const command =
        typeof toolArgs.cmd === "string"
          ? toolArgs.cmd
          : typeof toolArgs.command === "string"
            ? toolArgs.command
            : Array.isArray(toolArgs.command)
              ? toolArgs.command.join(" ")
              : "";
      return `Bash(${command})`;
    }
    case "write_stdin":
      return "Bash(write_stdin)";

    default:
      // Other tools: just the tool name
      return toolName;
  }
}

function extractShellCommand(toolArgs: ToolArgs): string | string[] | null {
  const cmd = toolArgs.cmd;
  if (typeof cmd === "string") {
    return cmd;
  }
  const command = toolArgs.command;
  if (typeof command === "string" || Array.isArray(command)) {
    return command;
  }
  return null;
}

/**
 * Check if query matches a permission pattern
 */
function matchesPattern(
  toolName: string,
  query: string,
  pattern: string,
  workingDirectory: string,
  engine: PermissionEngine,
): boolean {
  const matcherOptions: MatcherOptions =
    engine === "v2"
      ? { canonicalizeToolNames: true, allowBareToolFallback: true }
      : { canonicalizeToolNames: false, allowBareToolFallback: false };
  const toolForMatch = engine === "v2" ? canonicalToolName(toolName) : toolName;
  // File tools use glob matching
  if (FILE_TOOLS.includes(toolForMatch)) {
    return matchesFilePattern(query, pattern, workingDirectory, matcherOptions);
  }

  // Bash uses prefix matching
  const v2ShellTool = engine === "v2" && isShellToolName(toolName);
  if (toolForMatch === "Bash" || v2ShellTool) {
    return matchesBashPattern(query, pattern, matcherOptions);
  }

  // Other tools use simple name matching
  return matchesToolPattern(toolForMatch, pattern, matcherOptions);
}

/**
 * Subagent types that are safe to auto-approve by default.
 * Some are read-only explorers; others are memory-rooted writers whose
 * mutations are constrained by the memory-subagent sandbox.
 */
const SAFE_AUTO_APPROVE_SUBAGENT_TYPES = new Set([
  "recall", // Conversation history search - Skill, Bash, Read
  "Recall",
  "reflection", // Memory reflection - writes constrained by memory-subagent sandbox
  "Reflection",
  "memory", // Memory worker - edits its private memory worktree under the same sandbox
]);

/**
 * Get default decision for a tool (when no rules match)
 */
function getDefaultDecision(
  toolName: string,
  toolArgs?: ToolArgs,
  modTools: Map<string, ModToolDefinition> = getAvailableModToolsRegistry(),
  mode?: string,
): PermissionDecision {
  // Strict mode: every tool defaults to "ask" so the approval callback
  // (or user) must explicitly allow it.
  if (mode === "strict") {
    return "ask";
  }

  const modApprovalPolicy = modToolApprovalPolicy(toolName, modTools);
  if (modApprovalPolicy !== undefined) {
    if (modApprovalPolicy === "auto") return "allow";
    if (modApprovalPolicy === "alwaysAsk") return "alwaysAsk";
    return "ask";
  }

  // Tools that run without asking in standard and acceptEdits modes.
  const autoAllowTools = [
    "Read",
    "Glob",
    "Grep",
    "LS",
    "write_stdin",
    "UpdatePlan",
    // Channel sends are scoped by routing + parentScope checks in the tool.
    "MessageChannel",
    // These only touch agent-owned state: the session task list, the
    // ~/.haruyuki/artifacts store, and prompts scheduled back to this agent.
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
    "read_artifact_file",
    "write_artifact_file",
    "Wake",
    "WatchPR",
    "AskUserQuestion",
    "AskUserQuestionAsync",
    // Writes one metadata row to the local transcript and is rate limited by
    // the topic-marker frequency gate; it never changes the context.
    "TopicMark",
    // Reads the derived topic index. No transcript writes, no context change.
    "TopicQuery",
    // Reads one conversation's cleaned visible text (F-06 R-5.4.2). Read-only,
    // refuses hidden / subagent / automated conversations, and is the
    // recommended alternative to paging raw transcripts; auto-allow for the
    // same reason `Read` is. The dream-run allowance below also needs it:
    // unattended `ask` would otherwise deny the run its own context tool.
    "SessionRead",
    // Semantic search over the agent's own transcript and memory vector index
    // (48-4 D-24): it reads committed indexes and live parent text, never
    // writes, never builds, and never reads a hidden conversation. Auto-allow
    // for the same reason `Read` and `SessionRead` are.
    "RecallSearch",
  ];

  if (autoAllowTools.includes(toolName)) {
    return "allow";
  }

  // Task tool: auto-approve safe subagent types
  if (canonicalToolName(toolName) === "Task") {
    const subagentType =
      typeof toolArgs?.subagent_type === "string" ? toolArgs.subagent_type : "";
    if (SAFE_AUTO_APPROVE_SUBAGENT_TYPES.has(subagentType)) {
      return "allow";
    }
    // Other subagent types require approval
    return "ask";
  }

  // Everything else defaults to ask
  return "ask";
}

/**
 * Check permission for a tool execution with hook support.
 * When the decision would be "ask" (show permission dialog), runs PermissionRequest hooks
 * which can auto-allow (exit 0) or auto-deny (exit 2) without showing UI.
 *
 * @param toolName - Name of the tool
 * @param toolArgs - Tool arguments
 * @param permissions - Loaded permission rules
 * @param workingDirectory - Current working directory
 */
export async function checkPermissionWithHooks(
  toolName: string,
  toolArgs: ToolArgs,
  permissions: PermissionRules,
  workingDirectory: string = process.cwd(),
  modeState?: PermissionModeState,
  agentId?: string,
  modPermissions: Map<
    string,
    ModPermissionDefinition
  > = getAvailableModPermissionsRegistry(),
  modTools: Map<string, ModToolDefinition> = getAvailableModToolsRegistry(),
  modPermissionOptions: ModPermissionCheckOptions = {},
): Promise<PermissionCheckResult> {
  // A-02 (D20): expand once and feed both the decision and the mod-permission
  // callback the same value; re-expanding per consumer could drift if a mod
  // mutates the environment between the calls.
  const expandedArgs = expandPathArgs(toolName, toolArgs, workingDirectory);

  // First, check permission using normal rules
  let result = checkPermissionExpanded(
    toolName,
    expandedArgs,
    permissions,
    workingDirectory,
    modeState,
    agentId,
    modTools,
  );

  if (result.decision !== "deny") {
    const modDecision = await checkModPermissions(
      {
        agentId: agentId ?? null,
        conversationId: modPermissionOptions.conversationId ?? null,
        toolCallId: modPermissionOptions.toolCallId ?? null,
        toolName,
        args: expandedArgs,
        cwd: workingDirectory,
        workingDirectory,
        permissionMode: modeState?.mode ?? permissionMode.getMode(),
        phase: modPermissionOptions.phase ?? "approval",
      },
      modPermissions,
      modPermissionOptions.modContext,
    );
    if (modDecision) {
      if (result.decision !== "alwaysAsk" || modDecision.decision === "deny") {
        result = {
          decision: modDecision.decision,
          matchedRule: modDecision.matchedRule,
          reason: modDecision.reason ?? `Matched ${modDecision.matchedRule}`,
        };
      }
    }
  }

  // If decision is "ask", run PermissionRequest hooks to see if they auto-allow/deny
  if (result.decision === "ask") {
    // Hooks deliberately keep the model's raw arguments: `tool_input` is the
    // model payload contract, so a hook that judges by path must expand it
    // itself (A-02/D20). The decision above and the mod callback use the
    // expanded value.
    const hookResult = await runPermissionRequestHooks(
      toolName,
      toolArgs,
      "ask",
      undefined,
      workingDirectory,
      agentId,
    );

    // If hook blocked (exit code 2), deny the permission
    if (hookResult.blocked) {
      const feedback = hookResult.feedback.join("\n") || "Denied by hook";
      return {
        decision: "deny",
        matchedRule: "PermissionRequest hook",
        reason: feedback,
      };
    }

    // If hook succeeded (exit code 0 from any hook), allow the permission
    // Check if any hook ran and returned success
    const anyHookAllowed = hookResult.results.some(
      (r) => r.exitCode === 0 && !r.timedOut && !r.error,
    );
    if (anyHookAllowed) {
      return {
        decision: "allow",
        matchedRule: "PermissionRequest hook",
        reason: "Allowed by hook",
      };
    }
  }

  return result;
}
