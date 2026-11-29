import type {
  AgentCreateParams,
  AgentState,
} from "@letta-ai/letta-client/resources/agents/agents";
import type {
  Conversation,
  ConversationCreateParams,
} from "@letta-ai/letta-client/resources/conversations/conversations";
import type WebSocket from "ws";
import { createAgentWithBaseToolsRecovery } from "@/agent/create";
import { DEFAULT_CREATED_AGENT_BASE_TOOLS } from "@/agent/create-agent-request";
import { type ConversationUpdateBody, getBackend } from "@/backend";
import {
  createEphemeralConversation,
  type EphemeralConversationCreateBody,
} from "@/backend/api/ephemeral-conversations";
import { migratePermissionMode } from "@/permissions/mode";
import { canonicalizeRoot } from "@/permissions/sandbox-policy";
import { resolveWorkspaceSandbox } from "@/permissions/workspace-sandbox";
import { settingsManager } from "@/settings-manager";
import type { RuntimeScope, RuntimeStartCommand } from "@/types/protocol_v2";
import {
  getOrCreateProcessTransport,
  subscribeListenerConnection,
} from "@/websocket/listener/connection";
import { getBootWorkingDirectory } from "@/websocket/listener/cwd";
import { switchConversationWorkingDirectory } from "@/websocket/listener/cwd-change";
import { registerRuntimeExternalTools } from "@/websocket/listener/external-tools";
import {
  HIDDEN_CONVERSATION_READ_ONLY,
  isHiddenConversationAnnotation,
} from "@/websocket/listener/hidden-conversation-guard";
import {
  getOrCreateConversationPermissionModeStateRef,
  persistPermissionModeMapForRuntime,
} from "@/websocket/listener/permission-mode";
import { scheduleQueuePump } from "@/websocket/listener/queue";
import { isRuntimeStartCommand } from "@/websocket/listener/runtime-start-validation";
import { assertRuntimeWorkspaceSandboxChangeAllowed } from "@/websocket/listener/runtime-workspace-sandbox";
import {
  isModeLocked,
  PERMISSION_MODE_LOCKED,
} from "@/websocket/listener/scheduled-turn-permission";
import type {
  ConversationRuntime,
  ListenerConnectionId,
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "@/websocket/listener/types";
import type {
  GetOrCreateScopedRuntime,
  RunDetachedListenerTask,
  SafeSocketSend,
} from "./types";

type RuntimeStartScope = RuntimeScope<string | null>;

type ReplaySyncStateForRuntime = (
  listenerRuntime: ListenerRuntime,
  socket: WebSocket,
  scope: RuntimeStartScope,
  opts?: {
    recoverApprovals?: boolean;
    forceDeviceStatus?: boolean;
    connectionId?: string;
  },
) => Promise<void>;

type RuntimeStartCommandContext = {
  socket: WebSocket;
  connectionId: ListenerConnectionId;
  runtime: ListenerRuntime;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
  getOrCreateScopedRuntime: GetOrCreateScopedRuntime;
  replaySyncStateForRuntime: ReplaySyncStateForRuntime;
  queuePumpOptions?: StartListenerOptions;
  processQueuedTurn?: ProcessQueuedTurn;
  createEphemeralConversation?: typeof createEphemeralConversation;
  retrieveConversation?: (conversationId: string) => Promise<Conversation>;
};

type CreatedResources = {
  agent: boolean;
  conversation: boolean;
};

function buildDefaultConversation(agent: AgentState): Conversation {
  const now = new Date().toISOString();
  return {
    id: "default",
    agent_id: agent.id,
    archived: false,
    archived_at: null,
    created_at: now,
    updated_at: now,
    last_message_at: null,
    summary: null,
    in_context_message_ids: [],
  } as Conversation;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function hasString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function buildRuntimeScope(
  agent: AgentState | null,
  conversation: Conversation,
): RuntimeStartScope {
  return {
    agent_id: agent?.id ?? null,
    conversation_id: conversation.id,
  };
}

function sendRuntimeStartResponse(
  context: RuntimeStartCommandContext,
  parsed: RuntimeStartCommand,
  response: {
    success: boolean;
    runtime: RuntimeStartScope | null;
    agent: AgentState | null;
    conversation: Conversation | null;
    created: CreatedResources;
    error?: string;
    /** Present only when the command asked for a tier. */
    mode_applied?: boolean;
    /** Lock at the tier decision moment. Present with `mode_applied`. */
    permission_mode_locked?: boolean;
    /** Stable marker for a refused tier change (`permission_mode_locked`). */
    error_code?: string;
  },
): boolean {
  return context.safeSocketSend(
    context.socket,
    {
      type: "runtime_start_response",
      request_id: parsed.request_id,
      ...response,
      ...(response.success && parsed.execution_settings !== undefined
        ? { execution_settings: parsed.execution_settings }
        : {}),
    },
    "listener_runtime_start_send_failed",
    "listener_runtime_start",
  );
}

function validateRuntimeStartShape(parsed: RuntimeStartCommand): void {
  const hasAgentId = hasString(parsed.agent_id);
  const hasCreateAgent = parsed.create_agent !== undefined;
  const hasConversationId = hasString(parsed.conversation_id);
  const hasCreateConversation = parsed.create_conversation !== undefined;

  if (parsed.agent_id !== undefined && !hasAgentId) {
    throw new Error("runtime_start agent_id must be a non-empty string");
  }
  if (parsed.conversation_id !== undefined && !hasConversationId) {
    throw new Error("runtime_start conversation_id must be a non-empty string");
  }
  if (hasAgentId && hasCreateAgent) {
    throw new Error(
      "runtime_start agent_id cannot be combined with create_agent",
    );
  }
  if (
    !hasAgentId &&
    !hasCreateAgent &&
    !hasConversationId &&
    !hasCreateConversation
  ) {
    throw new Error("runtime_start requires an agent or conversation");
  }
  if (hasConversationId && hasCreateConversation) {
    throw new Error(
      "runtime_start conversation_id cannot be combined with create_conversation",
    );
  }
}

/**
 * Match the CLI's own created-agent defaults: when the client does not
 * specify server-side tools, attach the harness default set and disable the
 * haruyuki agent type's base tools/rules so server defaults never leak in.
 */
export function applyCreatedAgentServerToolDefaults(
  body: AgentCreateParams,
): AgentCreateParams {
  if (
    body.tools !== undefined ||
    body.include_base_tools !== undefined ||
    body.include_base_tool_rules !== undefined
  ) {
    return body;
  }
  return {
    ...body,
    tools: [...DEFAULT_CREATED_AGENT_BASE_TOOLS],
    include_base_tools: false,
    include_base_tool_rules: false,
  };
}

async function resolveRuntimeStartAgent(
  parsed: RuntimeStartCommand,
  created: CreatedResources,
): Promise<AgentState | null> {
  if (!parsed.create_agent && !hasString(parsed.agent_id)) return null;

  const backend = getBackend();
  if (parsed.create_agent) {
    const withMemfs = parsed.create_agent.memfs !== false;
    const { prepareRawCreateAgentBodyForMemfs, enableMemfsIfCloud } =
      await import("@/agent/memory-filesystem");
    const requestedBody = applyCreatedAgentServerToolDefaults(
      parsed.create_agent.body,
    );
    const appliedHarnessToolDefaults =
      requestedBody !== parsed.create_agent.body;
    const body = withMemfs
      ? await prepareRawCreateAgentBodyForMemfs(requestedBody)
      : requestedBody;
    const agent = appliedHarnessToolDefaults
      ? await createAgentWithBaseToolsRecovery(
          (tools) => backend.createAgent({ ...body, tools }),
          [...DEFAULT_CREATED_AGENT_BASE_TOOLS],
        )
      : await backend.createAgent(body);
    if (withMemfs) {
      // Finish memfs setup (settings, repo clone, legacy tool detach) without
      // blocking runtime start. The tag is already stamped at creation, so
      // lazy sync paths can complete this even if the process dies here.
      void enableMemfsIfCloud(agent.id);
    } else {
      // Worker-style agent: no memfs of its own; a memory scope may be
      // provided per session (MEMORY_DIR + HARUYUKI_MEMORY_DIR_EXPLICIT).
      settingsManager.setMemfsEnabled(agent.id, false);
    }
    created.agent = true;
    if (parsed.create_agent.pin_global !== false) {
      settingsManager.pinAgent(agent.id);
    }
    return agent;
  }

  return backend.retrieveAgent(parsed.agent_id as string);
}

async function resolveRuntimeStartConversation(
  parsed: RuntimeStartCommand,
  agent: AgentState | null,
  created: CreatedResources,
  createEphemeral: (
    body: EphemeralConversationCreateBody,
  ) => Promise<
    Conversation | Awaited<ReturnType<typeof createEphemeralConversation>>
  >,
  retrieveConversation: (conversationId: string) => Promise<Conversation>,
): Promise<Conversation> {
  const backend = getBackend();
  if (hasString(parsed.conversation_id)) {
    if (parsed.conversation_id === "default") {
      if (!agent) {
        throw new Error("Agent-free runtimes require a persisted conversation");
      }
      return buildDefaultConversation(agent);
    }
    const conversation = await retrieveConversation(parsed.conversation_id);
    // F-01/D-9: hidden conversations are viewable but read-only. Nothing in the
    // scope resolution below writes to the conversation, but returning it would
    // let the client resume a runtime and start turns on it, so refuse here.
    if (isHiddenConversationAnnotation(conversation)) {
      throw new Error(HIDDEN_CONVERSATION_READ_ONLY);
    }
    const conversationAgentId = conversation.agent_id ?? null;
    if (conversationAgentId !== (agent?.id ?? null)) {
      throw new Error(
        agent
          ? `Conversation ${conversation.id} belongs to ${conversationAgentId}, not ${agent.id}`
          : `Conversation ${conversation.id} is agent-backed; provide agent_id`,
      );
    }
    return conversation;
  }

  if (!agent) {
    const body = parsed.create_conversation?.body as
      | EphemeralConversationCreateBody
      | undefined;
    if (!body || !hasString(body.model) || typeof body.system !== "string") {
      throw new Error(
        "Agent-free conversation creation requires body.model and body.system",
      );
    }
    const conversation = await createEphemeral(body);
    created.conversation = true;
    return conversation as unknown as Conversation;
  }
  const conversation = await backend.createConversation({
    ...(parsed.create_conversation?.body ?? {}),
    agent_id: agent.id,
  } as ConversationCreateParams);
  created.conversation = true;
  return conversation;
}

const LEGACY_SUMMARY_PREFIX_BY_SOURCE_TAG: Readonly<Record<string, string>> = {
  "channel:discord": "discord",
  "channel:slack": "slack",
  "channel:telegram": "telegram",
  "origin:schedule": "schedule",
};

function removeMatchingSourcePrefix(
  summary: string | null | undefined,
  sourceTags: readonly string[],
): string | null | undefined {
  if (typeof summary !== "string") return summary;

  const match = summary.match(/^\s*\[([^\]]+)\]\s*/);
  if (!match) return summary;

  const prefix = match[1]?.trim().toLowerCase();
  const matchesSourceTag = sourceTags.some(
    (tag) => LEGACY_SUMMARY_PREFIX_BY_SOURCE_TAG[tag] === prefix,
  );
  return matchesSourceTag ? summary.slice(match[0].length) : summary;
}

async function applyRuntimeStartConversationSourceTags(
  parsed: RuntimeStartCommand,
  conversation: Conversation,
): Promise<Conversation> {
  const sourceTags = parsed.conversation_source_tags;
  if (conversation.id === "default" || !sourceTags?.length) {
    return conversation;
  }

  const currentTags = Reflect.get(conversation, "tags");
  const existingTags = Array.isArray(currentTags)
    ? currentTags.filter((tag): tag is string => typeof tag === "string")
    : [];
  const missingTags = sourceTags.filter((tag) => !existingTags.includes(tag));
  const summary = removeMatchingSourcePrefix(conversation.summary, sourceTags);
  const summaryChanged = summary !== conversation.summary;
  if (missingTags.length === 0 && !summaryChanged) {
    return conversation;
  }

  return getBackend().updateConversation(conversation.id, {
    ...(missingTags.length > 0
      ? { tags: [...new Set([...existingTags, ...missingTags])] }
      : {}),
    ...(summaryChanged ? { summary } : {}),
  } as ConversationUpdateBody);
}

export async function applyRuntimeStartState(
  parsed: RuntimeStartCommand,
  context: RuntimeStartCommandContext,
  scope: RuntimeStartScope,
  scopedRuntime: ConversationRuntime,
): Promise<RuntimeStartTierDecision> {
  if (parsed.execution_settings !== undefined) {
    if (
      (scopedRuntime.turnLifecycle.kind !== "idle" ||
        scopedRuntime.queueRuntime.length > 0) &&
      JSON.stringify(scopedRuntime.executionSettings) !==
        JSON.stringify(parsed.execution_settings)
    ) {
      throw new Error(
        "Cannot change execution settings while the conversation has active or queued work",
      );
    }
    scopedRuntime.executionSettings = structuredClone(
      parsed.execution_settings,
    );
  }
  const workspaceSandbox = parsed.workspace_sandbox
    ? resolveWorkspaceSandbox({
        root: parsed.workspace_sandbox.root,
        isolationRoot: parsed.workspace_sandbox.isolation_root,
      })
    : undefined;
  const requestedWorkingDirectory =
    parsed.cwd ??
    workspaceSandbox?.root ??
    getBootWorkingDirectory(context.runtime);
  const canonicalWorkingDirectory = canonicalizeRoot(requestedWorkingDirectory);
  if (
    workspaceSandbox &&
    canonicalWorkingDirectory !== workspaceSandbox.root &&
    !canonicalWorkingDirectory.startsWith(`${workspaceSandbox.root}/`)
  ) {
    throw new Error(
      "runtime_start cwd must be inside the workspace sandbox root",
    );
  }
  assertRuntimeWorkspaceSandboxChangeAllowed(
    context.runtime,
    scopedRuntime,
    workspaceSandbox,
  );
  scopedRuntime.workspaceSandbox = workspaceSandbox;

  if (
    parsed.skill_sources === undefined &&
    parsed.preserve_skill_sources !== true
  ) {
    scopedRuntime.skillSources = undefined;
    context.runtime.skillSourcesByConversation.delete(scopedRuntime.key);
  } else if (parsed.skill_sources !== undefined) {
    const skillSources = [...new Set(parsed.skill_sources)];
    scopedRuntime.skillSources = skillSources;
    context.runtime.skillSourcesByConversation.set(
      scopedRuntime.key,
      skillSources,
    );
  }

  let modeApplied = false;
  let permissionModeLocked = false;
  if (parsed.mode) {
    const mode = migratePermissionMode(parsed.mode);
    if (!mode) {
      throw new Error(`Unsupported permission mode: ${parsed.mode}`);
    }
    // A scheduled run owns this conversation's tier for its whole window. The
    // request is refused for the tier only — the start, cwd and the rest of the
    // state still apply — and the response says so with a stable marker, the
    // same one `change_device_state` answers with.
    // Snapshot the lock once, where the decision is made: the reply must
    // describe *this* moment. Re-reading it while building the response would
    // let a run that starts or ends in between contradict the decision it
    // reports (refused but "unlocked", or applied and "locked").
    permissionModeLocked = isModeLocked(
      context.runtime,
      scope.agent_id,
      scope.conversation_id,
    );
    if (!permissionModeLocked) {
      const state = getOrCreateConversationPermissionModeStateRef(
        context.runtime,
        scope.agent_id,
        scope.conversation_id,
      );
      state.mode = mode;
      persistPermissionModeMapForRuntime(context.runtime);
      modeApplied = true;
    }
  }

  if (parsed.cwd !== undefined || workspaceSandbox) {
    await switchConversationWorkingDirectory({
      runtime: context.runtime,
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      workingDirectory: requestedWorkingDirectory,
      emitStatus: false,
      statusRuntime: scopedRuntime,
      statusSocket: context.socket,
    });
  }

  return { modeApplied, permissionModeLocked };
}

/**
 * What the tier half of a start decided, at the instant it decided it.
 *
 * `permissionModeLocked` is a **snapshot**: the reply describes the decision
 * moment, not the current lock. `device_status` is the live authority — it is
 * pushed on both lock transitions — and the two can legitimately differ once a
 * scheduled run starts or ends after this decision.
 */
type RuntimeStartTierDecision = {
  modeApplied: boolean;
  permissionModeLocked: boolean;
};

/**
 * The reply's tier fields, built from the decision snapshot.
 *
 * Nothing here reads the live lock, so interleaving a lock transition between
 * the decision and the reply cannot produce a self-contradicting answer.
 */
export function buildRuntimeStartTierFields(
  requestedMode: string | undefined,
  decision: RuntimeStartTierDecision,
): {
  mode_applied?: boolean;
  permission_mode_locked?: boolean;
  error_code?: string;
} {
  if (!requestedMode) return {};
  return {
    mode_applied: decision.modeApplied,
    permission_mode_locked: decision.permissionModeLocked,
    ...(decision.modeApplied ? {} : { error_code: PERMISSION_MODE_LOCKED }),
  };
}

export async function handleRuntimeStartCommand(
  parsed: RuntimeStartCommand,
  context: RuntimeStartCommandContext,
): Promise<boolean> {
  const created = { agent: false, conversation: false };
  let agent: AgentState | null = null;
  let conversation: Conversation | null = null;
  let runtimeScope: RuntimeStartScope | null = null;
  let scopedRuntime: ConversationRuntime | null = null;
  let shouldReplayState = false;
  let startResponseSent = false;

  try {
    validateRuntimeStartShape(parsed);
    agent = await resolveRuntimeStartAgent(parsed, created);
    const backend = getBackend();
    const createEphemeral =
      context.createEphemeralConversation ??
      backend.createEphemeralConversation?.bind(backend) ??
      createEphemeralConversation;
    conversation = await resolveRuntimeStartConversation(
      parsed,
      agent,
      created,
      createEphemeral,
      context.retrieveConversation ??
        ((id) => backend.retrieveConversation(id)),
    );
    conversation = await applyRuntimeStartConversationSourceTags(
      parsed,
      conversation,
    );
    runtimeScope = buildRuntimeScope(agent, conversation);
    const { connectionId } = context;
    const assertConnectionOpen = () => {
      if (
        context.runtime.connections.size > 0 &&
        (!context.runtime.connections.has(connectionId) ||
          context.runtime.connections.get(connectionId)?.cancellation.signal
            .aborted)
      ) {
        throw new Error("App-server connection closed during runtime start");
      }
    };
    assertConnectionOpen();
    scopedRuntime = context.getOrCreateScopedRuntime(
      context.runtime,
      runtimeScope.agent_id,
      runtimeScope.conversation_id,
    );
    const startState = await applyRuntimeStartState(
      parsed,
      context,
      runtimeScope,
      scopedRuntime,
    );
    assertConnectionOpen();
    subscribeListenerConnection(context.runtime, connectionId, runtimeScope);
    registerRuntimeExternalTools(
      context.runtime,
      connectionId,
      runtimeScope,
      parsed.external_tools ?? [],
    );

    if (parsed.wait_for_replay) {
      await context.replaySyncStateForRuntime(
        context.runtime,
        context.socket,
        runtimeScope,
        {
          recoverApprovals: parsed.recover_approvals !== false,
          forceDeviceStatus: parsed.force_device_status !== false,
          connectionId,
        },
      );
    }
    startResponseSent = sendRuntimeStartResponse(context, parsed, {
      success: true,
      runtime: runtimeScope,
      agent,
      conversation,
      created,
      // Only when the caller asked for a usable tier: a client that never sends
      // `mode` sees exactly the fields it saw before. The gate matches the one
      // `applyRuntimeStartState` used, so an empty value reports nothing.
      // Built from the decision snapshot: see `buildRuntimeStartTierFields`.
      ...buildRuntimeStartTierFields(parsed.mode, startState),
    });
    shouldReplayState = startResponseSent && !parsed.wait_for_replay;
  } catch (error) {
    sendRuntimeStartResponse(context, parsed, {
      success: false,
      runtime: null,
      agent,
      conversation,
      created,
      error: getErrorMessage(error, "Failed to start runtime"),
    });
  }

  if (shouldReplayState && runtimeScope) {
    await context.replaySyncStateForRuntime(
      context.runtime,
      context.socket,
      runtimeScope,
      {
        recoverApprovals: parsed.recover_approvals !== false,
        forceDeviceStatus: parsed.force_device_status !== false,
        connectionId: context.connectionId,
      },
    );
  }

  // Startup can attempt the queue before a new connection has subscribed.
  // Retry after this scope's initial replay so accepted work cannot interleave
  // with approval recovery or execute after a failed runtime_start.
  if (
    startResponseSent &&
    scopedRuntime?.queueRuntime?.isEmpty === false &&
    context.queuePumpOptions &&
    context.processQueuedTurn
  ) {
    scheduleQueuePump(
      scopedRuntime,
      getOrCreateProcessTransport(context.runtime),
      context.queuePumpOptions,
      context.processQueuedTurn,
    );
  }

  return true;
}

export function handleRuntimeStartProtocolCommand(
  parsed: unknown,
  context: RuntimeStartCommandContext,
): boolean {
  if (!isRuntimeStartCommand(parsed)) {
    return false;
  }

  context.runDetachedListenerTask("runtime_start", async () => {
    await handleRuntimeStartCommand(parsed, context);
  });
  return true;
}
