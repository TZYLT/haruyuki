/**
 * `runtime_start`'s tier write obeys the scheduled-run lock.
 *
 * The second of the two tier write entry points (the other is
 * `change_device_state`). A locked conversation must refuse `mode` with the same
 * stable marker, while the start itself and everything else it carries keep
 * working — refusing the whole start would strand the client for the length of
 * a scheduled run.
 *
 * The same file pins the other half of the contract: a start that *omits* `mode`
 * must not touch the saved preference, so adopting an existing conversation or
 * reconnecting re-reports the tier the user chose.
 */

import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { __testSetBackend, type AgentCreateBody } from "@/backend";
import { LocalBackend } from "@/backend/local";
import { permissionMode } from "@/permissions/mode";
import type { RuntimeStartCommand } from "@/types/protocol_v2";
import { openListenerConnection } from "@/websocket/listener/connection";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { createRuntime } from "@/websocket/listener/lifecycle";
import {
  getConversationPermissionModeState,
  getOrCreateConversationPermissionModeStateRef,
  getPermissionModeScopeKey,
  loadPersistedPermissionModeMap,
  persistPermissionModeMapForRuntime,
} from "@/websocket/listener/permission-mode";
import { buildDeviceStatus } from "@/websocket/listener/protocol-outbound";
import { resetRemoteSettingsCache } from "@/websocket/listener/remote-settings";
import {
  __testResetScheduledTurnPermissions,
  clearScheduledRunPermission,
  isModeLocked,
  registerScheduledRunPermission,
} from "@/websocket/listener/scheduled-turn-permission";
import type {
  ListenerRuntime,
  StartListenerOptions,
} from "@/websocket/listener/types";
import {
  applyRuntimeStartState,
  buildRuntimeStartTierFields,
  handleRuntimeStartCommand,
} from "./runtime-start";

// Each test builds a real LocalBackend, whose memory repository runs git; under
// parallel file load that exceeds bun's 5s default.
setDefaultTimeout(30_000);

const originalHome = process.env.HOME;
let tempHome: string | null = null;
let storageDir: string | null = null;

beforeEach(async () => {
  tempHome = await mkdtemp(join(tmpdir(), "runtime-start-lock-home-"));
  storageDir = await mkdtemp(join(tmpdir(), "runtime-start-lock-"));
  process.env.HOME = tempHome;
  resetRemoteSettingsCache();
  __testResetScheduledTurnPermissions();
});

afterEach(async () => {
  __testSetBackend(null);
  __testResetScheduledTurnPermissions();
  resetRemoteSettingsCache();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  for (const directory of [tempHome, storageDir]) {
    if (!directory) continue;
    // Windows can still hold a directory the backend just used; a retry and a
    // tolerated failure keep the cleanup from failing an unrelated test.
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    }).catch(() => {});
  }
  tempHome = null;
  storageDir = null;
});

/**
 * The `runtime_start_response` for one request. Other frames (status pushes,
 * replay projections) can arrive after the response, so the newest message on
 * the socket is not necessarily the answer.
 */
function startResponse(
  responses: Array<Record<string, unknown>>,
  requestId: string,
): Record<string, unknown> {
  const frame = responses.find(
    (candidate) =>
      candidate.type === "runtime_start_response" &&
      candidate.request_id === requestId,
  );
  if (!frame) throw new Error(`no runtime_start_response for ${requestId}`);
  return frame;
}

/** A real local backend, a listener with one open connection, and the context. */
async function setup(): Promise<{
  agentId: string;
  listener: ListenerRuntime;
  command: RuntimeStartCommand;
  responses: Array<Record<string, unknown>>;
  context: Parameters<typeof handleRuntimeStartCommand>[1];
}> {
  const backend = new LocalBackend({
    storageDir: storageDir as string,
    executionMode: "deterministic",
  });
  __testSetBackend(backend);
  const agent = await backend.createAgent({
    name: "Locked",
    model: "anthropic/claude-sonnet-4-6",
  } as AgentCreateBody);

  const listener = createRuntime();
  const responses: Array<Record<string, unknown>> = [];
  openListenerConnection({
    runtime: listener,
    connectionId: "test",
    writer: {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    },
    options: {} as StartListenerOptions,
  });
  const context: Parameters<typeof handleRuntimeStartCommand>[1] = {
    socket: {} as WebSocket,
    connectionId: "test",
    runtime: listener,
    safeSocketSend: (_socket, data) => {
      responses.push(data as Record<string, unknown>);
      return true;
    },
    runDetachedListenerTask: () => {},
    getOrCreateScopedRuntime,
    replaySyncStateForRuntime: async () => {},
  };
  const command: RuntimeStartCommand = {
    type: "runtime_start",
    request_id: "start",
    agent_id: agent.id,
    conversation_id: "default",
    recover_approvals: false,
  };
  return { agentId: agent.id, listener, command, responses, context };
}

test("a locked runtime_start refuses mode, keeps the start, and reports why", async () => {
  const { agentId, listener, command, responses, context } = await setup();

  // The user's preference, persisted as a real write would.
  getOrCreateConversationPermissionModeStateRef(
    listener,
    agentId,
    "default",
  ).mode = "acceptEdits";
  persistPermissionModeMapForRuntime(listener);

  registerScheduledRunPermission(listener, {
    runId: "run-lock",
    agentId,
    conversationId: "default",
    mode: "unrestricted",
  });

  await handleRuntimeStartCommand({ ...command, mode: "strict" }, context);

  expect(startResponse(responses, "start")).toMatchObject({
    type: "runtime_start_response",
    request_id: "start",
    success: true,
    mode_applied: false,
    permission_mode_locked: true,
    error_code: "permission_mode_locked",
  });
  expect(
    getConversationPermissionModeState(listener, agentId, "default").mode,
  ).toBe("acceptEdits");

  // No mode requested: the three fields stay off the wire, so a client that
  // never sends `mode` sees exactly the response it saw before.
  await handleRuntimeStartCommand(
    { ...command, request_id: "no-mode" },
    context,
  );
  const plain = startResponse(responses, "no-mode");
  expect(plain.success).toBe(true);
  expect(plain).not.toHaveProperty("mode_applied");
  expect(plain).not.toHaveProperty("permission_mode_locked");
  expect(plain).not.toHaveProperty("error_code");

  // Once the run releases the conversation the same request applies.
  __testResetScheduledTurnPermissions();
  await handleRuntimeStartCommand(
    { ...command, mode: "strict", request_id: "unlock" },
    context,
  );
  const applied = startResponse(responses, "unlock");
  expect(applied).toMatchObject({
    success: true,
    mode_applied: true,
    permission_mode_locked: false,
  });
  expect(applied).not.toHaveProperty("error_code");
  expect(
    getConversationPermissionModeState(listener, agentId, "default").mode,
  ).toBe("strict");
});

/** The decision inputs for a start that asks for `strict` on the default chat. */
function decisionInputs(
  agentId: string,
  listener: ListenerRuntime,
  command: RuntimeStartCommand,
  context: Parameters<typeof handleRuntimeStartCommand>[1],
) {
  const scope = {
    agent_id: agentId,
    conversation_id: "default",
  } as const;
  return {
    parsed: { ...command, mode: "strict" as const },
    context,
    scope,
    scopedRuntime: getOrCreateScopedRuntime(listener, agentId, "default"),
  };
}

test("a refusal snapshot survives the run unlocking before the reply", async () => {
  const { agentId, listener, command, context } = await setup();
  getOrCreateConversationPermissionModeStateRef(
    listener,
    agentId,
    "default",
  ).mode = "acceptEdits";
  registerScheduledRunPermission(listener, {
    runId: "run-refusal",
    agentId,
    conversationId: "default",
    mode: "unrestricted",
  });

  const inputs = decisionInputs(agentId, listener, command, context);
  const decision = await applyRuntimeStartState(
    inputs.parsed,
    inputs.context,
    inputs.scope,
    inputs.scopedRuntime,
  );
  expect(decision).toEqual({
    modeApplied: false,
    permissionModeLocked: true,
  });

  // The run ends in the gap before the reply is built.
  clearScheduledRunPermission(listener, "run-refusal");
  expect(isModeLocked(listener, agentId, "default")).toBe(false);

  // The reply still describes the decision: refused, locked, with the marker.
  expect(buildRuntimeStartTierFields("strict", decision)).toEqual({
    mode_applied: false,
    permission_mode_locked: true,
    error_code: "permission_mode_locked",
  });
  // And the tier genuinely was not written.
  expect(
    getConversationPermissionModeState(listener, agentId, "default").mode,
  ).toBe("acceptEdits");
});

test("an acceptance snapshot stays applied when a run starts before the reply", async () => {
  const { agentId, listener, command, context } = await setup();

  const inputs = decisionInputs(agentId, listener, command, context);
  const decision = await applyRuntimeStartState(
    inputs.parsed,
    inputs.context,
    inputs.scope,
    inputs.scopedRuntime,
  );
  expect(decision).toEqual({
    modeApplied: true,
    permissionModeLocked: false,
  });

  // A run starts in the gap before the reply is built.
  registerScheduledRunPermission(listener, {
    runId: "run-late",
    agentId,
    conversationId: "default",
    mode: "unrestricted",
  });
  expect(isModeLocked(listener, agentId, "default")).toBe(true);

  // The reply still reports the write it actually made, and no refusal marker.
  const fields = buildRuntimeStartTierFields("strict", decision);
  expect(fields).toEqual({
    mode_applied: true,
    permission_mode_locked: false,
  });
  expect(fields).not.toHaveProperty("error_code");
  expect(
    getConversationPermissionModeState(listener, agentId, "default").mode,
  ).toBe("strict");
});

test("the reply keeps the refusal decision when the run unlocks during replay", async () => {
  const { agentId, listener, command, context, responses } = await setup();
  getOrCreateConversationPermissionModeStateRef(
    listener,
    agentId,
    "default",
  ).mode = "acceptEdits";
  registerScheduledRunPermission(listener, {
    runId: "run-during-replay",
    agentId,
    conversationId: "default",
    mode: "unrestricted",
  });
  // The reply is built after the replay await; the run ends inside it.
  context.replaySyncStateForRuntime = async () => {
    clearScheduledRunPermission(listener, "run-during-replay");
  };

  await handleRuntimeStartCommand(
    { ...command, mode: "strict", wait_for_replay: true },
    context,
  );

  expect(startResponse(responses, "start")).toMatchObject({
    mode_applied: false,
    permission_mode_locked: true,
    error_code: "permission_mode_locked",
  });
  expect(
    getConversationPermissionModeState(listener, agentId, "default").mode,
  ).toBe("acceptEdits");
});

test("the reply keeps an accepted write when a run locks during replay", async () => {
  const { agentId, listener, command, context, responses } = await setup();
  // The tier is written first; the run starts inside the replay await.
  context.replaySyncStateForRuntime = async () => {
    registerScheduledRunPermission(listener, {
      runId: "run-after-accept",
      agentId,
      conversationId: "default",
      mode: "unrestricted",
    });
  };

  await handleRuntimeStartCommand(
    { ...command, mode: "strict", wait_for_replay: true },
    context,
  );

  const reply = startResponse(responses, "start");
  expect(reply).toMatchObject({
    mode_applied: true,
    permission_mode_locked: false,
  });
  expect(reply).not.toHaveProperty("error_code");
  expect(
    getConversationPermissionModeState(listener, agentId, "default").mode,
  ).toBe("strict");
});

test("an uninitialized scope falls back to the session mode and stores nothing", async () => {
  const { agentId, listener, command, responses, context } = await setup();
  const scopeKey = getPermissionModeScopeKey(agentId, "default");
  expect(listener.permissionModeByConversation.has(scopeKey)).toBe(false);

  await handleRuntimeStartCommand({ ...command, request_id: "fresh" }, context);

  expect(startResponse(responses, "fresh").success).toBe(true);
  // No stored tier existed, so the read is the session fallback — not a value
  // this start produced — and the start wrote neither memory nor disk.
  expect(
    getConversationPermissionModeState(listener, agentId, "default").mode,
  ).toBe(permissionMode.getMode());
  expect(listener.permissionModeByConversation.has(scopeKey)).toBe(false);
  expect(loadPersistedPermissionModeMap().get(scopeKey)).toBeUndefined();
});

test("a start without mode keeps the saved preference across adoption and reconnect", async () => {
  const { agentId, listener, command, responses, context } = await setup();

  // The user's choice, already saved — what an adopted conversation and a
  // reconnecting client both have to see again.
  getOrCreateConversationPermissionModeStateRef(
    listener,
    agentId,
    "default",
  ).mode = "strict";
  persistPermissionModeMapForRuntime(listener);
  const scopeKey = getPermissionModeScopeKey(agentId, "default");
  expect(loadPersistedPermissionModeMap().get(scopeKey)?.mode).toBe("strict");

  // Adoption: runtime_start names the existing conversation and no tier.
  await handleRuntimeStartCommand({ ...command, request_id: "adopt" }, context);

  const adoption = startResponse(responses, "adopt");
  expect(adoption.success).toBe(true);
  expect(adoption).not.toHaveProperty("mode_applied");
  expect(
    getConversationPermissionModeState(listener, agentId, "default").mode,
  ).toBe("strict");
  expect(loadPersistedPermissionModeMap().get(scopeKey)?.mode).toBe("strict");

  // Reconnect/replay: the scoped status both GUI shells render reports it.
  const status = buildDeviceStatus(listener, {
    agent_id: agentId,
    conversation_id: "default",
  });
  expect(status.current_permission_mode).toBe("strict");
  expect(status.permission_mode_locked).toBe(false);

  // Process restart: a fresh runtime loads the persisted map and agrees, so the
  // mixed-client case cannot silently reset to the session default.
  const restarted = createRuntime();
  expect(
    getConversationPermissionModeState(restarted, agentId, "default").mode,
  ).toBe("strict");
});
