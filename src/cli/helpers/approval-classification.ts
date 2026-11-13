import type { ApprovalContext } from "@/permissions/analyzer";
import { checkToolPermission, getToolSchema } from "@/tools/manager";
import type { PermissionModeState } from "@/tools/permission-mode-state";
import { debugWarn } from "@/utils/debug";
import { safeJsonParseOr } from "./safe-json-parse";
import type { ApprovalRequest } from "./stream-processor";

type ToolPermission = Awaited<ReturnType<typeof checkToolPermission>>;

export type ClassifiedApproval<TContext = ApprovalContext | null> = {
  approval: ApprovalRequest;
  permission: ToolPermission;
  context: TContext | null;
  parsedArgs: Record<string, unknown>;
  missingRequiredArgs?: string[];
  denyReason?: string;
};

export type ApprovalClassification<TContext = ApprovalContext | null> = {
  needsUserInput: ClassifiedApproval<TContext>[];
  autoAllowed: ClassifiedApproval<TContext>[];
  autoDenied: ClassifiedApproval<TContext>[];
};

export type ClassifyApprovalsOptions<TContext = ApprovalContext | null> = {
  getContext?: (
    toolName: string,
    parsedArgs: Record<string, unknown>,
    workingDirectory?: string,
  ) => Promise<TContext>;
  treatAskAsDeny?: boolean;
  denyReasonForAsk?: string;
  missingNameReason?: string;
  requireArgsForAutoApprove?: boolean;
  missingArgsReason?: (missing: string[]) => string;
  workingDirectory?: string;
  permissionModeState?: PermissionModeState;
  agentId?: string;
  toolContextId?: string | null;
};

/** The slice of a JSON Schema node this module reads. */
type NullabilitySchemaNode = {
  type?: unknown;
  const?: unknown;
  enum?: unknown;
  anyOf?: unknown;
  oneOf?: unknown;
};

function asSchemaNode(schema: unknown): NullabilitySchemaNode | null {
  if (schema === null || typeof schema !== "object") {
    return null;
  }
  return schema as NullabilitySchemaNode;
}

/**
 * True when this single schema node itself admits JSON `null` as a value.
 *
 * Covers the four shapes a tool schema uses to spell "nullable": `type: "null"`,
 * `type` as an array containing "null" (the usual `["string", "null"]`),
 * `const: null`, and an `enum` holding null. An unrecognised shape answers
 * false, so an unknown schema keeps the strict reading rather than silently
 * widening what counts as supplied.
 */
export function typeAllowsNull(schema: unknown): boolean {
  const node = asSchemaNode(schema);
  if (node === null) {
    return false;
  }
  if (node.type === "null") {
    return true;
  }
  if (Array.isArray(node.type) && node.type.includes("null")) {
    return true;
  }
  if ("const" in node && node.const === null) {
    return true;
  }
  if (Array.isArray(node.enum) && node.enum.some((value) => value === null)) {
    return true;
  }
  return false;
}

/**
 * True when this schema node admits `null` anywhere — on the node itself or
 * inside an `anyOf` / `oneOf` branch.
 *
 * One null-admitting branch is enough. This answers "is null a legal value
 * here", not "is the value valid for every branch": the model that sent null
 * satisfied that branch, and the job here is only to decide whether an explicit
 * null is a supplied value or an omitted one.
 */
export function schemaAllowsNull(schema: unknown): boolean {
  if (typeAllowsNull(schema)) {
    return true;
  }
  const node = asSchemaNode(schema);
  if (node === null) {
    return false;
  }
  for (const branches of [node.anyOf, node.oneOf]) {
    if (
      Array.isArray(branches) &&
      branches.some((branch) => schemaAllowsNull(branch))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Required-argument keys the tool call did not supply.
 *
 * A key is supplied when it is present in the arguments with any value other
 * than `undefined`. An explicit `null` is a supplied value: it is only counted
 * as missing when the parameter's schema does not admit null (e.g. `type:
 * "string"`), because then the caller really did leave the parameter without a
 * usable value.
 */
export async function getMissingRequiredArgs(
  toolName: string,
  parsedArgs: Record<string, unknown>,
  toolContextId?: string | null,
): Promise<string[]> {
  const schema = getToolSchema(toolName, toolContextId);
  const inputSchema = schema?.input_schema as
    | { required?: string[]; properties?: Record<string, unknown> }
    | undefined;
  const required = inputSchema?.required || [];
  const properties = inputSchema?.properties;
  return required.filter((key) => {
    // Absent and explicitly undefined both mean "not supplied".
    if (!(key in parsedArgs) || parsedArgs[key] === undefined) {
      return true;
    }
    if (parsedArgs[key] !== null) {
      return false;
    }
    // An explicit null is supplied unless this parameter disallows null.
    return !schemaAllowsNull(properties?.[key]);
  });
}

function formatMissingRequiredArgsReason(
  toolName: string,
  parsedArgs: Record<string, unknown>,
  missingRequiredArgs: string[],
  argsParse?: ParsedToolArgs,
): string {
  const received = Object.keys(parsedArgs).join(", ");
  const base =
    `${toolName} tool missing required parameter${missingRequiredArgs.length > 1 ? "s" : ""}: ` +
    `${missingRequiredArgs.join(", ")}. Received parameters: ${received}`;

  // No arguments at all reached the client. That is almost never the model
  // omitting them: the payload was dropped or truncated in transit. Say so,
  // otherwise the model "fixes" a call that was already correct and retries
  // byte-identically until it burns the turn budget.
  if (argsParse?.parseFailed) {
    return (
      `${base}. The raw arguments (${argsParse.rawLength} chars) were not valid JSON, ` +
      `so they were lost or truncated in transit. Do not resend an identical call - ` +
      `re-issue it with the arguments restructured (e.g. write long payloads to a file first).`
    );
  }
  if (argsParse?.argsEmpty) {
    return (
      `${base}. The tool call arrived with empty arguments, which usually means they were ` +
      `dropped in transit rather than omitted by you. Do not resend an identical call - ` +
      `re-issue it with the arguments restructured (e.g. write long payloads to a file first).`
    );
  }
  return base;
}

type ParsedToolArgs = {
  parsedArgs: Record<string, unknown>;
  /** Raw arguments were non-empty but could not be parsed as JSON. */
  parseFailed: boolean;
  /** Raw arguments were absent, empty, or parsed to an object with no keys. */
  argsEmpty: boolean;
  rawLength: number;
};

function parseToolArgs(rawArgs: string | undefined): ParsedToolArgs {
  const raw = rawArgs ?? "";
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      parsedArgs: {},
      parseFailed: false,
      argsEmpty: true,
      rawLength: 0,
    };
  }
  const parsed = safeJsonParseOr<Record<string, unknown> | null>(trimmed, null);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      parsedArgs: {},
      parseFailed: true,
      argsEmpty: false,
      rawLength: raw.length,
    };
  }
  return {
    parsedArgs: parsed,
    parseFailed: false,
    argsEmpty: Object.keys(parsed).length === 0,
    rawLength: raw.length,
  };
}

export async function classifyApprovals<TContext = ApprovalContext | null>(
  approvals: ApprovalRequest[],
  opts: ClassifyApprovalsOptions<TContext> = {},
): Promise<ApprovalClassification<TContext>> {
  const needsUserInput: ClassifiedApproval<TContext>[] = [];
  const autoAllowed: ClassifiedApproval<TContext>[] = [];
  const autoDenied: ClassifiedApproval<TContext>[] = [];
  const denyReasonForAsk =
    opts.denyReasonForAsk ?? "Tool requires approval (headless mode)";
  const missingNameReason =
    opts.missingNameReason ?? "Tool call incomplete - missing name";

  for (const approval of approvals) {
    const toolName = approval.toolName;
    if (!toolName) {
      autoDenied.push({
        approval,
        permission: { decision: "deny", reason: missingNameReason },
        context: null,
        parsedArgs: {},
        denyReason: missingNameReason,
      });
      continue;
    }

    const argsParse = parseToolArgs(approval.toolArgs);
    const parsedArgs = argsParse.parsedArgs;
    if (argsParse.parseFailed) {
      debugWarn(
        "approval-classification",
        `Tool call ${approval.toolCallId} (${toolName}) had unparseable arguments ` +
          `(${argsParse.rawLength} chars); treating as empty`,
      );
    }

    if (opts.requireArgsForAutoApprove) {
      const missingRequiredArgs = await getMissingRequiredArgs(
        toolName,
        parsedArgs,
        opts.toolContextId,
      );
      if (missingRequiredArgs.length > 0) {
        const denyReason = opts.missingArgsReason
          ? opts.missingArgsReason(missingRequiredArgs)
          : formatMissingRequiredArgsReason(
              toolName,
              parsedArgs,
              missingRequiredArgs,
              argsParse,
            );
        autoDenied.push({
          approval,
          permission: { decision: "deny", reason: denyReason },
          context: null,
          parsedArgs,
          missingRequiredArgs,
          denyReason,
        });
        continue;
      }
    }

    const permission = await checkToolPermission(
      toolName,
      parsedArgs,
      opts.workingDirectory,
      opts.permissionModeState,
      opts.agentId,
      opts.toolContextId,
      approval.toolCallId,
    );
    const context = opts.getContext
      ? await opts.getContext(toolName, parsedArgs, opts.workingDirectory)
      : null;
    const decision = permission.decision;

    const needsHumanApproval = decision === "ask" || decision === "alwaysAsk";

    if (needsHumanApproval && opts.treatAskAsDeny) {
      autoDenied.push({
        approval,
        permission,
        context,
        parsedArgs,
        denyReason: denyReasonForAsk,
      });
      continue;
    }

    const entry: ClassifiedApproval<TContext> = {
      approval,
      permission,
      context,
      parsedArgs,
    };

    if (needsHumanApproval) {
      needsUserInput.push(entry);
    } else if (decision === "deny") {
      autoDenied.push(entry);
    } else {
      autoAllowed.push(entry);
    }
  }

  return { needsUserInput, autoAllowed, autoDenied };
}
