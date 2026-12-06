/**
 * Client-level coverage for the M5-A additive command families added to
 * `AppServerClient` (cron, dream, compaction, usage).
 *
 * Kept in its own file so the original `app-server-client.test.ts` keeps its
 * size; each family gets a table-driven proof that the wrapper sends the right
 * discriminant and only resolves the matching response type + request id.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeClient,
  expectFamilyCorrelation,
  FAMILY_RUNTIME,
  FakeSocket,
  sentCommand,
} from "@/test-utils/app-server-client-harness";
import {
  APP_SERVER_UNKNOWN_FAMILY_CODE,
  APP_SERVER_UNKNOWN_FAMILY_TEXT,
  AppServerUnknownFamilyError,
  isAppServerFamilyCommandType,
} from "./app-server-client-families";
import type { AppServerCommandBody } from "./app-server-client-shared";
import type { EmbeddingConnectPatch } from "./types/app-server-protocol";

const runtime = FAMILY_RUNTIME;

afterEach(() => {
  FakeSocket.instances = [];
});

describe("cron family helpers", () => {
  test("every cron wrapper sends its discriminant and correlates its response", async () => {
    await expectFamilyCorrelation([
      {
        name: "cronList",
        expectedType: "cron_list",
        responseType: "cron_list_response",
        invoke: (client) => client.cronList(),
      },
      {
        name: "cronGet",
        expectedType: "cron_get",
        responseType: "cron_get_response",
        invoke: (client) => client.cronGet({ task_id: "task-1" }),
      },
      {
        name: "cronAdd",
        expectedType: "cron_add",
        responseType: "cron_add_response",
        invoke: (client) =>
          client.cronAdd({
            agent_id: "agent-1",
            name: "Task",
            description: "A schedule",
            cron: "*/5 * * * *",
            recurring: true,
            prompt: "Do the work",
          }),
      },
      {
        name: "cronUpdate",
        expectedType: "cron_update",
        responseType: "cron_update_response",
        invoke: (client) =>
          client.cronUpdate({ task_id: "task-1", prompt: "Updated" }),
      },
      {
        name: "cronDelete",
        expectedType: "cron_delete",
        responseType: "cron_delete_response",
        invoke: (client) => client.cronDelete({ task_id: "task-1" }),
      },
      {
        name: "cronDeleteAll",
        expectedType: "cron_delete_all",
        responseType: "cron_delete_all_response",
        invoke: (client) => client.cronDeleteAll({ agent_id: "agent-1" }),
      },
      {
        name: "cronRuns",
        expectedType: "cron_runs",
        responseType: "cron_runs_response",
        invoke: (client) =>
          client.cronRuns({ task_id: "task-1", limit: 10, offset: 0 }),
      },
      {
        name: "cronTrigger",
        expectedType: "cron_trigger",
        responseType: "cron_trigger_response",
        invoke: (client) => client.cronTrigger({ task_id: "task-1" }),
      },
      {
        name: "cronPause",
        expectedType: "cron_pause",
        responseType: "cron_pause_response",
        invoke: (client) => client.cronPause({ task_id: "task-1" }),
      },
      {
        name: "cronResume",
        expectedType: "cron_resume",
        responseType: "cron_resume_response",
        invoke: (client) =>
          client.cronResume({
            task_id: "task-1",
            scheduled_for: "2026-11-01T00:00:00.000Z",
          }),
      },
    ]);
  });

  test("cronAdd resolves the cron_add_response task shape", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.cronAdd({
      agent_id: "agent-1",
      name: "Task",
      description: "A schedule",
      cron: "*/5 * * * *",
      recurring: true,
      prompt: "Do the work",
    });
    const sent = sentCommand(socket);
    const response = {
      type: "cron_add_response",
      request_id: sent.request_id,
      success: true,
      task: {
        id: "task-1",
        agent_id: "agent-1",
        conversation_id: "conv-1",
        name: "Task",
        cron: "*/5 * * * *",
        recurring: true,
        prompt: "Do the work",
        type: "prompt",
        payload: "Do the work",
        permission: "unrestricted",
        catch_up: false,
        timeout_minutes: 30,
        wait_minutes: 10,
      },
    };
    socket.receive(response);
    expect(await pending).toMatchObject(response);
    client.close();
  });

  test("cronList resolves the cron_list_response task list", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.cronList({ agent_id: "agent-1" });
    const sent = sentCommand(socket);
    expect(sent).toMatchObject({
      type: "cron_list",
      agent_id: "agent-1",
    });
    const response = {
      type: "cron_list_response",
      request_id: sent.request_id,
      success: true,
      tasks: [{ id: "task-1" }, { id: "task-2" }],
    };
    socket.receive(response);
    expect(await pending).toMatchObject(response);
    client.close();
  });

  test("passes a success:false cron_trigger_response through", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.cronTrigger({ task_id: "task-1" });
    const sent = sentCommand(socket);
    const failure = {
      type: "cron_trigger_response",
      request_id: sent.request_id,
      success: false,
      found: false,
      error: "Cron task not found",
    };
    socket.receive(failure);
    expect(await pending).toMatchObject(failure);
    client.close();
  });

  test("cronUpdate sends the F-05 fields, including the task_type wire name", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.cronUpdate({
      task_id: "task-1",
      task_type: "command",
      payload: "compact",
      target: { kind: "existing", conversation_id: "conv-1" },
      permission: "acceptEdits",
      catch_up: true,
      timeout_minutes: 0,
      wait_minutes: 5,
    });
    const sent = sentCommand(socket);
    expect(sent).toMatchObject({
      type: "cron_update",
      task_id: "task-1",
      task_type: "command",
      payload: "compact",
      target: { kind: "existing", conversation_id: "conv-1" },
      permission: "acceptEdits",
      catch_up: true,
      timeout_minutes: 0,
      wait_minutes: 5,
    });
    socket.receive({
      type: "cron_update_response",
      request_id: sent.request_id,
      success: true,
    });
    await pending;
    client.close();
  });

  test("reuses a caller-supplied request_id", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.cronGet({
      task_id: "task-1",
      request_id: "client-42",
    });
    expect(sentCommand(socket)).toMatchObject({
      type: "cron_get",
      request_id: "client-42",
      task_id: "task-1",
    });
    socket.receive({
      type: "cron_get_response",
      request_id: "client-42",
      success: true,
      found: false,
      task: null,
    });
    await pending;
    client.close();
  });
});

describe("dream family helpers", () => {
  test("every dream wrapper sends its discriminant and correlates its response", async () => {
    await expectFamilyCorrelation([
      {
        name: "dreamStatus",
        expectedType: "dream_status",
        responseType: "dream_status_response",
        invoke: (client) => client.dreamStatus({ runtime }),
      },
      {
        name: "dreamRun",
        expectedType: "dream_run",
        responseType: "dream_run_response",
        invoke: (client) => client.dreamRun({ runtime, trigger: "manual" }),
      },
      {
        name: "getDreamSettings",
        expectedType: "get_dream_settings",
        responseType: "get_dream_settings_response",
        invoke: (client) => client.getDreamSettings({ runtime }),
      },
      {
        name: "setDreamSettings",
        expectedType: "set_dream_settings",
        responseType: "set_dream_settings_response",
        invoke: (client) =>
          client.setDreamSettings({
            runtime,
            settings: { enabled: true, autoTrigger: false },
            scope: "agent",
          }),
      },
      {
        name: "dreamNoteAppend",
        expectedType: "dream_note_append",
        responseType: "dream_note_append_response",
        invoke: (client) =>
          client.dreamNoteAppend({ runtime, text: "review system/human.md" }),
      },
      {
        name: "dreamNotesList",
        expectedType: "dream_notes_list",
        responseType: "dream_notes_list_response",
        invoke: (client) => client.dreamNotesList({ runtime }),
      },
      {
        name: "dreamNoteRemove",
        expectedType: "dream_note_remove",
        responseType: "dream_note_remove_response",
        invoke: (client) =>
          client.dreamNoteRemove({ runtime, note_id: "note-1" }),
      },
      {
        name: "dreamNotesClear",
        expectedType: "dream_notes_clear",
        responseType: "dream_notes_clear_response",
        invoke: (client) => client.dreamNotesClear({ runtime }),
      },
    ]);
  });

  test("dreamNoteAppend sends the text and passes a queue refusal through", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.dreamNoteAppend({
      runtime,
      text: "review system/human.md",
    });
    const sent = sentCommand(socket);
    expect(sent).toMatchObject({
      type: "dream_note_append",
      runtime,
      text: "review system/human.md",
    });
    const refusal = {
      type: "dream_note_append_response",
      request_id: sent.request_id,
      success: false,
      note: null,
      error: "The dream note queue is full (50 notes)",
    };
    socket.receive(refusal);
    expect(await pending).toMatchObject(refusal);
    client.close();
  });

  test("surfaces a declined dream_run launch", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.dreamRun({ runtime, trigger: "manual" });
    const sent = sentCommand(socket);
    const decline = {
      type: "dream_run_response",
      request_id: sent.request_id,
      success: true,
      started: false,
      reason: "A dream run is already active",
    };
    socket.receive(decline);
    expect(await pending).toMatchObject(decline);
    client.close();
  });

  test("setDreamSettings sends the patch and scope", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.setDreamSettings({
      runtime,
      settings: { enabled: true, tiers: { task: false } },
      scope: "global",
    });
    expect(sentCommand(socket)).toMatchObject({
      type: "set_dream_settings",
      runtime,
      settings: { enabled: true, tiers: { task: false } },
      scope: "global",
    });
    socket.receive({
      type: "set_dream_settings_response",
      request_id: sentCommand(socket).request_id,
      success: true,
      settings: null,
    });
    await pending;
    client.close();
  });
});

describe("compaction family helpers", () => {
  test("every compaction wrapper sends its discriminant and correlates its response", async () => {
    await expectFamilyCorrelation([
      {
        name: "compactionPrepare",
        expectedType: "compaction_prepare",
        responseType: "compaction_prepare_response",
        invoke: (client) =>
          client.compactionPrepare({ conversation_id: "conv-1" }),
      },
      {
        name: "compactionCommit",
        expectedType: "compaction_commit",
        responseType: "compaction_commit_response",
        invoke: (client) =>
          client.compactionCommit({
            conversation_id: "conv-1",
            prepare_id: "prep-1",
            block_index: 2,
          }),
      },
      {
        name: "compactionCancel",
        expectedType: "compaction_cancel",
        responseType: "compaction_cancel_response",
        invoke: (client) =>
          client.compactionCancel({
            conversation_id: "conv-1",
            prepare_id: "prep-1",
          }),
      },
    ]);
  });

  test("compactionPrepare resolves the prepare_id and topic report", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.compactionPrepare({
      conversation_id: "conv-1",
      body: { agent_id: "agent-1" },
    });
    const sent = sentCommand(socket);
    expect(sentCommand(socket)).toMatchObject({
      type: "compaction_prepare",
      conversation_id: "conv-1",
      body: { agent_id: "agent-1" },
    });
    const response = {
      type: "compaction_prepare_response",
      request_id: sent.request_id,
      success: true,
      prepare_id: "prep-1",
      topic_report: { blocks: [] },
    };
    socket.receive(response);
    expect(await pending).toMatchObject(response);
    client.close();
  });

  test("compactionCommit surfaces the prepare_expired failure", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.compactionCommit({
      conversation_id: "conv-1",
      prepare_id: "stale-prep",
    });
    const sent = sentCommand(socket);
    // Mirrors `COMPACTION_PREPARE_EXPIRED_TEXT` from the listener, so the test
    // pins the wire prefix a desktop keys on rather than a placeholder.
    const expired = {
      type: "compaction_commit_response",
      request_id: sent.request_id,
      success: false,
      error:
        "prepare_expired: this compaction preview is no longer pending (it expired, was cancelled, or was already committed). Run compaction_prepare again to get a fresh preview.",
    };
    socket.receive(expired);
    const result = await pending;
    expect(result).toMatchObject({
      type: "compaction_commit_response",
      request_id: sent.request_id,
      success: false,
    });
    expect(result.error).toStartWith("prepare_expired:");
    client.close();
  });
});

describe("usage family helper", () => {
  test("usageAggregate sends the filters and resolves the totals", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.usageAggregate({
      agent_id: "agent-1",
      run_id: "run-1",
      from: "2026-10-01T00:00:00.000Z",
    });
    expect(sentCommand(socket)).toMatchObject({
      type: "usage_aggregate",
      agent_id: "agent-1",
      run_id: "run-1",
      from: "2026-10-01T00:00:00.000Z",
    });
    const response = {
      type: "usage_aggregate_response",
      request_id: sentCommand(socket).request_id,
      success: true,
      totals: { turns: 1 },
      runs: [{ runId: "run-1", outcomes: ["success"] }],
    };
    socket.receive(response);
    expect(await pending).toMatchObject(response);
    client.close();
  });
});

describe("0.7.0 batch 2 family helpers (P-10 / P-11 / P-13)", () => {
  test("every batch-2 wrapper sends its discriminant and correlates its response", async () => {
    await expectFamilyCorrelation([
      {
        name: "messageSearch",
        expectedType: "message_search",
        responseType: "message_search_response",
        body: { runtime, query: "needle" },
        invoke: (client) => client.messageSearch({ runtime, query: "needle" }),
      },
      {
        name: "recallSettingsGet",
        expectedType: "recall_settings_get",
        responseType: "recall_settings_get_response",
        body: { runtime },
        invoke: (client) => client.recallSettingsGet({ runtime }),
      },
      {
        name: "recallSettingsSet",
        expectedType: "recall_settings_set",
        responseType: "recall_settings_set_response",
        body: { runtime, patch: { limit: 8 } },
        invoke: (client) =>
          client.recallSettingsSet({ runtime, patch: { limit: 8 } }),
      },
      {
        name: "agentPersonalityApply",
        expectedType: "agent_personality_apply",
        responseType: "agent_personality_apply_response",
        body: { agent_id: "agent-1", personality: "memo" },
        invoke: (client) =>
          client.agentPersonalityApply({
            agent_id: "agent-1",
            personality: "memo",
          }),
      },
    ]);
  });

  test("agentPersonalityApply carries an explicit agent_id, not a runtime scope", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.agentPersonalityApply({
      agent_id: "agent-7",
      personality: "linus",
    });
    // P-13 acts on the named agent, which need not be the caller's; the wire
    // shape must not grow a `runtime` field as the embedding family has.
    expect(sentCommand(socket)).toMatchObject({
      type: "agent_personality_apply",
      agent_id: "agent-7",
      personality: "linus",
    });
    expect(sentCommand(socket)).not.toHaveProperty("runtime");

    const response = {
      type: "agent_personality_apply_response",
      request_id: sentCommand(socket).request_id,
      success: true,
      changed: true,
      applied: false,
      requires_recompile: true,
    };
    socket.receive(response);
    expect(await pending).toMatchObject(response);
    client.close();
  });
});

describe("correlation isolation", () => {
  test("ignores a response with the wrong type or request_id", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.dreamStatus({ runtime });
    const requestId = sentCommand(socket).request_id;
    // Wrong type, then wrong id, then the matching frame.
    socket.receive({
      type: "dream_run_response",
      request_id: requestId,
      success: true,
      started: false,
    });
    socket.receive({
      type: "dream_status_response",
      request_id: "other-request",
      success: true,
      status: null,
    });
    const matching = {
      type: "dream_status_response",
      request_id: requestId,
      success: true,
      status: null,
    };
    socket.receive(matching);
    expect(await pending).toMatchObject(matching);
    client.close();
  });
});

describe("context pending / topics family helpers", () => {
  test("every M1 wrapper sends its discriminant and correlates its response", async () => {
    await expectFamilyCorrelation([
      {
        name: "contextPending",
        expectedType: "context_pending",
        responseType: "context_pending_response",
        body: { conversation_id: "conv-1", agent_id: "agent-1" },
        invoke: (client) =>
          client.contextPending({
            conversation_id: "conv-1",
            agent_id: "agent-1",
          }),
      },
      {
        name: "topicIndex",
        expectedType: "topic_index",
        responseType: "topic_index_response",
        body: { agent_id: "agent-1", limit: 25 },
        invoke: (client) =>
          client.topicIndex({ agent_id: "agent-1", limit: 25 }),
      },
      {
        name: "topicList",
        expectedType: "topic_list",
        responseType: "topic_list_response",
        body: { conversation_id: "conv-1", agent_id: "agent-1" },
        invoke: (client) =>
          client.topicList({ conversation_id: "conv-1", agent_id: "agent-1" }),
      },
      {
        name: "topicMark",
        expectedType: "topic_mark",
        responseType: "topic_mark_response",
        body: {
          conversation_id: "conv-1",
          agent_id: "agent-1",
          title: "Release train",
          summary: "Cut 0.7.0",
        },
        invoke: (client) =>
          client.topicMark({
            conversation_id: "conv-1",
            agent_id: "agent-1",
            title: "Release train",
            summary: "Cut 0.7.0",
          }),
      },
    ]);
  });
});

describe("passive-recall maintenance family helpers", () => {
  test("every recall wrapper sends its discriminant and correlates its response", async () => {
    await expectFamilyCorrelation([
      {
        name: "recallBuild",
        expectedType: "recall_build",
        responseType: "recall_build_response",
        body: { runtime, timeout_ms: 5000 },
        invoke: (client) => client.recallBuild({ runtime, timeout_ms: 5000 }),
      },
      {
        name: "recallNow",
        expectedType: "recall_now",
        responseType: "recall_now_response",
        body: { runtime, query: "release notes", timeout_ms: 0 },
        invoke: (client) =>
          client.recallNow({
            runtime,
            query: "release notes",
            timeout_ms: 0,
          }),
      },
    ]);
  });
});

describe("local MemFS maintenance family helpers", () => {
  test("every memfs wrapper sends its discriminant and correlates its response", async () => {
    await expectFamilyCorrelation([
      {
        name: "disableMemfs",
        expectedType: "disable_memfs",
        responseType: "disable_memfs_response",
        body: { agent_id: "agent-1" },
        invoke: (client) => client.disableMemfs({ agent_id: "agent-1" }),
      },
      {
        name: "syncMemfs",
        expectedType: "sync_memfs",
        responseType: "sync_memfs_response",
        body: { agent_id: "agent-1" },
        invoke: (client) => client.syncMemfs({ agent_id: "agent-1" }),
      },
      {
        name: "resetMemfs",
        expectedType: "reset_memfs",
        responseType: "reset_memfs_response",
        body: { agent_id: "agent-1" },
        invoke: (client) => client.resetMemfs({ agent_id: "agent-1" }),
      },
    ]);
  });
});

describe("memory repository remote family helpers", () => {
  test("every remote wrapper sends its discriminant and correlates its response", async () => {
    const agent = { agent_id: "agent-1" };
    await expectFamilyCorrelation([
      {
        name: "memoryRemoteSet",
        expectedType: "memory_remote_set",
        responseType: "memory_remote_set_response",
        body: { agent_id: "agent-1", url: "https://host/memory.git" },
        invoke: (client) =>
          client.memoryRemoteSet({
            ...agent,
            url: "https://host/memory.git",
          }),
      },
      {
        name: "memoryRemoteUnset",
        expectedType: "memory_remote_unset",
        responseType: "memory_remote_unset_response",
        body: agent,
        invoke: (client) => client.memoryRemoteUnset(agent),
      },
      {
        name: "memoryRemoteStatus",
        expectedType: "memory_remote_status",
        responseType: "memory_remote_status_response",
        body: agent,
        invoke: (client) => client.memoryRemoteStatus(agent),
      },
      {
        name: "memoryRemotePush",
        expectedType: "memory_remote_push",
        responseType: "memory_remote_push_response",
        body: agent,
        invoke: (client) => client.memoryRemotePush(agent),
      },
    ]);
  });
});

describe("embedding family helpers", () => {
  test("every embedding wrapper sends its discriminant and correlates its response", async () => {
    await expectFamilyCorrelation([
      {
        name: "embeddingStatus",
        expectedType: "embedding_status",
        responseType: "embedding_status_response",
        invoke: (client) => client.embeddingStatus({ runtime }),
      },
      {
        name: "embeddingConnect",
        expectedType: "embedding_connect",
        responseType: "embedding_connect_response",
        invoke: (client) =>
          client.embeddingConnect({
            runtime,
            patch: { enabled: true, weight: 0.5 },
          }),
      },
      {
        name: "embeddingEnable",
        expectedType: "embedding_enable",
        responseType: "embedding_enable_response",
        invoke: (client) => client.embeddingEnable({ runtime }),
      },
      {
        name: "embeddingDisable",
        expectedType: "embedding_disable",
        responseType: "embedding_disable_response",
        invoke: (client) => client.embeddingDisable({ runtime }),
      },
      {
        name: "embeddingBuild",
        expectedType: "embedding_build",
        responseType: "embedding_build_response",
        invoke: (client) =>
          client.embeddingBuild({
            runtime,
            mode: "full",
            keep_after_exit: true,
          }),
      },
      {
        name: "embeddingCancel",
        expectedType: "embedding_cancel",
        responseType: "embedding_cancel_response",
        invoke: (client) =>
          client.embeddingCancel({ runtime, build_id: "build-1" }),
      },
      {
        name: "embeddingProfilesList",
        expectedType: "embedding_profiles_list",
        responseType: "embedding_profiles_list_response",
        invoke: (client) => client.embeddingProfilesList({ runtime }),
      },
      {
        name: "embeddingProfileSelect",
        expectedType: "embedding_profile_select",
        responseType: "embedding_profile_select_response",
        invoke: (client) =>
          client.embeddingProfileSelect({ runtime, index: 1 }),
      },
      {
        name: "embeddingProfileDelete",
        expectedType: "embedding_profile_delete",
        responseType: "embedding_profile_delete_response",
        invoke: (client) =>
          client.embeddingProfileDelete({
            runtime,
            scope: "current",
            confirm: true,
          }),
      },
      {
        name: "embeddingSpaceReset",
        expectedType: "embedding_space_reset",
        responseType: "embedding_space_reset_response",
        invoke: (client) =>
          client.embeddingSpaceReset({
            runtime,
            target: "all",
            confirm: true,
            expected_spaces: ["space-1"],
          }),
      },
      {
        name: "embeddingProfilePin",
        expectedType: "embedding_profile_pin",
        responseType: "embedding_profile_pin_response",
        invoke: (client) =>
          client.embeddingProfilePin({ runtime, index: 1, pinned: true }),
      },
      {
        name: "embeddingConfigGet",
        expectedType: "embedding_config_get",
        responseType: "embedding_config_get_response",
        invoke: (client) => client.embeddingConfigGet({ runtime, key: "gpu" }),
      },
      {
        name: "embeddingConfigSet",
        expectedType: "embedding_config_set",
        responseType: "embedding_config_set_response",
        invoke: (client) =>
          client.embeddingConfigSet({
            runtime,
            key: "gpu",
            value: "off",
          }),
      },
      {
        name: "embeddingDevice",
        expectedType: "embedding_device",
        responseType: "embedding_device_response",
        invoke: (client) => client.embeddingDevice({ runtime }),
      },
      {
        name: "embeddingDeviceTest",
        expectedType: "embedding_device_test",
        responseType: "embedding_device_test_response",
        invoke: (client) => client.embeddingDeviceTest({ runtime }),
      },
    ]);
  });

  test("embeddingConnect forwards the patch, api_key included, and resolves the snapshot", async () => {
    const { client, socket } = createFakeClient();
    const patch: EmbeddingConnectPatch = {
      enabled: true,
      backend: "endpoint",
      endpoint: {
        kind: "openai",
        base_url: "https://api.example.com/v1",
        model: "text-embedding-3-small",
        dimensions: 1536,
      },
      // O-18: the write-only credential travels on the request only.
      api_key: "sk-test",
    };
    const pending = client.embeddingConnect({ runtime, patch });
    const sent = sentCommand(socket);
    expect(sent).toMatchObject({
      type: "embedding_connect",
      runtime,
      patch,
    });
    const response = {
      type: "embedding_connect_response",
      request_id: sent.request_id,
      success: true,
      settings: null,
      space_id: "space-1",
      requires_rebuild: true,
    };
    socket.receive(response);
    expect(await pending).toMatchObject(response);
    client.close();
  });

  test("embeddingProfileDelete resolves the removed-space count and rebuild flag", async () => {
    const { client, socket } = createFakeClient();
    const pending = client.embeddingProfileDelete({
      runtime,
      scope: "all",
      confirm: true,
    });
    const response = {
      type: "embedding_profile_delete_response",
      request_id: sentCommand(socket).request_id,
      success: true,
      removed_spaces: 2,
      requires_rebuild: true,
    };
    socket.receive(response);
    expect(await pending).toMatchObject(response);
    client.close();
  });
});

/**
 * The unknown-family catch-all is the only place this client answers locally
 * instead of sending a frame. It exists so a command the wrappers do not know
 * fails fast with a pinned message, rather than waiting out the socket timeout
 * for a response that can never correlate. The text is asserted verbatim: a
 * reword is a compatibility change, so it must be a deliberate edit here.
 */
const FAMILY_COMMAND_DISCRIMINANTS = [
  "cron_list",
  "cron_get",
  "cron_add",
  "cron_update",
  "cron_delete",
  "cron_delete_all",
  "cron_runs",
  "cron_trigger",
  "cron_pause",
  "cron_resume",
  "dream_status",
  "dream_run",
  "get_dream_settings",
  "set_dream_settings",
  "dream_note_append",
  "dream_notes_list",
  "dream_note_remove",
  "compaction_prepare",
  "compaction_commit",
  "compaction_cancel",
  "usage_aggregate",
  "recall_build",
  "recall_now",
  "disable_memfs",
  "sync_memfs",
  "reset_memfs",
  "memory_remote_set",
  "memory_remote_unset",
  "memory_remote_status",
  "memory_remote_push",
  "embedding_status",
  "embedding_connect",
  "embedding_enable",
  "embedding_disable",
  "embedding_build",
  "embedding_cancel",
  "embedding_profiles_list",
  "embedding_profile_select",
  "embedding_profile_delete",
  "embedding_space_reset",
  "embedding_profile_pin",
  "embedding_config_get",
  "embedding_config_set",
  "embedding_device",
  "embedding_device_test",
  "context_pending",
  "topic_index",
  "topic_list",
  "topic_mark",
] as const;

describe("unknown-family catch-all", () => {
  test("every wrapper discriminant is registered", () => {
    for (const commandType of FAMILY_COMMAND_DISCRIMINANTS) {
      expect(isAppServerFamilyCommandType(commandType), commandType).toBe(true);
    }
  });

  test("an unregistered command is rejected with the pinned text, never sent", async () => {
    const { client, socket } = createFakeClient();
    const rejection = await client
      .requestFamilyCommand(
        { type: "cron_unimplemented_probe" } as unknown as AppServerCommandBody,
        "cron_list_response",
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(rejection).toBeInstanceOf(AppServerUnknownFamilyError);
    expect(rejection).toMatchObject({
      name: "AppServerUnknownFamilyError",
      code: "not_implemented",
      commandType: "cron_unimplemented_probe",
      message:
        'not_implemented: this app-server client has no wrapper for the requested command (received "cron_unimplemented_probe")',
    });
    expect(APP_SERVER_UNKNOWN_FAMILY_CODE).toBe("not_implemented");
    expect(APP_SERVER_UNKNOWN_FAMILY_TEXT.startsWith("not_implemented: ")).toBe(
      true,
    );
    // The point of answering locally: nothing went on the wire, so there is no
    // request id to correlate and no pending request to time out.
    expect(socket.sent).toEqual([]);
    client.close();
  });
});
