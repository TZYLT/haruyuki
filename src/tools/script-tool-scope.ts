/**
 * The tool scope a script may use (CodeMode / `executeToolScript`).
 *
 * A script runs inside `node:vm` with host-realm hooks, so this scope is not a
 * security boundary; it is the visibility and permission seam. Given the
 * invoking turn's tool execution-context id it snapshots that context's
 * built-in tool registry, hides the tools a script must never reach
 * (subagents, user questions, workflow and code-mode recursion), and routes
 * every call through the same permission check and executor a direct tool
 * call uses.
 *
 * Approval cannot happen here: the script is already running and no prompt is
 * open for a tool it asks for mid-flight, so an `ask` is an error. The script
 * author calls the tool directly instead, adds an allow rule, or narrows what
 * the script may call.
 *
 * MCP is deliberately absent. Upstream's implementation reached agent MCP
 * tools through `@/cli/subcommands/mcp`, and `tools/` may not import `cli/`.
 * This scope therefore guarantees built-in tools only; MCP needs a seam the
 * layer rules allow, which this package does not add.
 */

import type { PermissionDecision } from "@/permissions/types";
import { getServerToolName } from "@/tools/tool-name-mapping";
import type {
  WorkflowToolInfo,
  WorkflowToolResult,
} from "@/tools/workflow/types.ts";

/**
 * The manager operations a scope needs, injected instead of imported.
 *
 * This module must stay a leaf: `tools/manager.ts` loads `tool-definitions`,
 * which loads every tool implementation, so a static import of the manager
 * here would put the CodeMode definition (which needs this scope) into a
 * `manager → tool-definitions → impl/code-mode → script-tool-scope → manager`
 * cycle. `madge` treats dynamic imports as edges too, so the seam is a value
 * installed once at manager startup.
 */
export interface ScriptToolAccess {
  getExecutionContextById(id: string): ScriptToolContext | undefined;
  checkToolPermission(
    toolName: string,
    toolArgs: Record<string, unknown>,
    workingDirectory: string,
    permissionModeState: undefined,
    agentId: string | undefined,
    toolContextId: string,
  ): Promise<{ decision: PermissionDecision }>;
  executeTool(
    internalName: string,
    toolArgs: Record<string, unknown>,
    options: { toolContextId: string },
  ): Promise<{ toolReturn: unknown; status: string }>;
}

/** The slice of an execution-context snapshot this module reads. */
export interface ScriptToolContext {
  toolRegistry: ReadonlyMap<string, { schema: { description: string } }>;
  workingDirectory: string;
  runtimeContext: { agentId?: string | null };
}

let scriptToolAccess: ScriptToolAccess | undefined;

/** Installed once by `tools/manager.ts`; the scope has no import of it. */
export function setScriptToolAccess(access: ScriptToolAccess): void {
  scriptToolAccess = access;
}

function access(): ScriptToolAccess {
  if (!scriptToolAccess) {
    throw new Error(
      "Script tool access is not installed; tools/manager.ts must call setScriptToolAccess.",
    );
  }
  return scriptToolAccess;
}

/**
 * Tools a script must not reach, listed by model-facing and by internal name
 * because they differ: the Agent tool is `Task` internally, and the
 * AskUserQuestion tool is `AskUserQuestionAsync` internally.
 */
export const SCRIPT_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "Task",
  "Agent",
  "AskUserQuestion",
  "AskUserQuestionAsync",
  "SendAgentMessage",
  "Workflow",
  "CodeMode",
]);

/** Lifetime tool-call cap for one script. Matches the engine's default. */
export const DEFAULT_MAX_SCRIPT_TOOL_CALLS = 200;

export interface ScriptToolScopeOptions {
  /** The invoking turn's tool execution context id (from a prepare or capture call). */
  toolContextId: string;
  /** Overrides the snapshot's runtime agent id; omit to use the snapshot's. */
  agentId?: string;
  /** Lifetime tool-call cap. Default 200. */
  maxToolCalls?: number;
}

export interface ScriptToolScope {
  /** Tools a script may call, in model-facing names. */
  listTools(): WorkflowToolInfo[];
  /** One tool's info, or undefined when it is not visible to scripts. */
  describeTool(name: string): WorkflowToolInfo | undefined;
  /** Runs a visible tool after the shared permission check. */
  callTool(name: string, args?: unknown): Promise<WorkflowToolResult>;
}

type ExecutionContext = ScriptToolContext;

interface ScriptToolTarget {
  internalName: string;
  info: WorkflowToolInfo;
}

/**
 * The agent id a script acts as: an explicit one wins, otherwise the
 * snapshot's runtime context. Reading it from the snapshot is what lets a
 * script run without an explicit parent agent id, while still resolving
 * permission rules and the cross-agent guard as that agent.
 */
export function resolveScriptAgentId(
  toolContextId: string,
  agentId?: string,
): string | undefined {
  if (agentId) return agentId;
  return (
    access().getExecutionContextById(toolContextId)?.runtimeContext.agentId ??
    undefined
  );
}

/** The visible tools, keyed by both the name a script uses and the internal one. */
function collectVisibleTools(context: ExecutionContext): {
  targets: Map<string, ScriptToolTarget>;
  infos: WorkflowToolInfo[];
} {
  const targets = new Map<string, ScriptToolTarget>();
  const infos: WorkflowToolInfo[] = [];
  const seen = new Set<string>();
  for (const [internalName, definition] of context.toolRegistry.entries()) {
    const name = getServerToolName(internalName);
    if (
      SCRIPT_EXCLUDED_TOOLS.has(name) ||
      SCRIPT_EXCLUDED_TOOLS.has(internalName)
    ) {
      continue;
    }
    const info: WorkflowToolInfo = {
      name,
      description: definition.schema.description,
    };
    const target: ScriptToolTarget = { internalName, info };
    targets.set(name, target);
    targets.set(internalName, target);
    if (!seen.has(name)) {
      seen.add(name);
      infos.push(info);
    }
  }
  return { targets, infos };
}

/**
 * Builds the tool scope for one script run over the invoking turn's snapshot.
 * Throws when the context id is unknown: a script without a tool snapshot can
 * do nothing, and failing at construction is clearer than one failed call.
 */
export function createScriptToolScope(
  options: ScriptToolScopeOptions,
): ScriptToolScope {
  const context = access().getExecutionContextById(options.toolContextId);
  if (!context) {
    throw new Error(
      `No tool execution context ${options.toolContextId}; a script needs the invoking turn's tool snapshot.`,
    );
  }
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_SCRIPT_TOOL_CALLS;
  if (!Number.isSafeInteger(maxToolCalls) || maxToolCalls <= 0) {
    throw new Error("maxToolCalls must be a positive safe integer.");
  }
  const { targets, infos } = collectVisibleTools(context);
  let toolCalls = 0;

  return {
    listTools: () => [...infos],
    describeTool: (name) => targets.get(name)?.info,
    callTool: async (name, args) => {
      const target = targets.get(name);
      if (!target) {
        throw new Error(`Tool ${name} is not available to scripts`);
      }
      if (
        args !== undefined &&
        (!args || typeof args !== "object" || Array.isArray(args))
      ) {
        throw new Error(`Tool ${name} requires an object argument.`);
      }
      if (toolCalls >= maxToolCalls) {
        throw new Error(
          `Script tool call cap of ${maxToolCalls} reached (${toolCalls} tool calls already made).`,
        );
      }
      toolCalls++;
      const toolArgs = (args ?? {}) as Record<string, unknown>;
      const { decision } = await access().checkToolPermission(
        target.info.name,
        toolArgs,
        context.workingDirectory,
        undefined,
        resolveScriptAgentId(options.toolContextId, options.agentId),
        options.toolContextId,
      );
      if (decision !== "allow") {
        throw new Error(
          `Tool ${target.info.name} ${
            decision === "deny"
              ? "is denied by permission rules"
              : "needs approval, which a script cannot request"
          }; call it directly or add an allow rule.`,
        );
      }
      const result = await access().executeTool(target.internalName, toolArgs, {
        toolContextId: options.toolContextId,
      });
      return {
        content: [
          {
            type: "text",
            text:
              typeof result.toolReturn === "string"
                ? result.toolReturn
                : JSON.stringify(result.toolReturn),
          },
        ],
        isError: result.status === "error",
      };
    },
  };
}
