/**
 * Additive command-family wrappers for {@link AppServerClient} (M5-A + F-07).
 *
 * The entry module keeps the socket plumbing and the core protocol helpers; the
 * per-family wrappers live here and only name the discriminant and response
 * type. `AppServerClient` implements the abstract `requestCommand` seam, so the
 * public method surface is unchanged and this module stays free of socket
 * details.
 */
import type {
  AppServerCommandBody,
  AppServerFamilyCommandBody,
  AppServerFamilyCommandOptions,
} from "./app-server-client-shared";
import type {
  AgentPersonalityApplyCommand,
  AgentPersonalityApplyResponseMessage,
  CompactionCancelCommand,
  CompactionCancelResponseMessage,
  CompactionCommitCommand,
  CompactionCommitResponseMessage,
  CompactionPrepareCommand,
  CompactionPrepareResponseMessage,
  ContextPendingCommand,
  ContextPendingResponseMessage,
  CronAddCommand,
  CronAddResponseMessage,
  CronDeleteAllCommand,
  CronDeleteAllResponseMessage,
  CronDeleteCommand,
  CronDeleteResponseMessage,
  CronGetCommand,
  CronGetResponseMessage,
  CronListCommand,
  CronListResponseMessage,
  CronPauseCommand,
  CronPauseResponseMessage,
  CronResumeCommand,
  CronResumeResponseMessage,
  CronRunsCommand,
  CronRunsResponseMessage,
  CronTriggerCommand,
  CronTriggerResponseMessage,
  CronUpdateCommand,
  CronUpdateResponseMessage,
  DisableMemfsCommand,
  DisableMemfsResponseMessage,
  DreamNoteAppendCommand,
  DreamNoteAppendResponseMessage,
  DreamNoteRemoveCommand,
  DreamNoteRemoveResponseMessage,
  DreamNotesClearCommand,
  DreamNotesClearResponseMessage,
  DreamNotesListCommand,
  DreamNotesListResponseMessage,
  DreamRunCommand,
  DreamRunResponseMessage,
  DreamStatusCommand,
  DreamStatusResponseMessage,
  EmbeddingBuildCommand,
  EmbeddingBuildResponseMessage,
  EmbeddingCancelCommand,
  EmbeddingCancelResponseMessage,
  EmbeddingConfigGetCommand,
  EmbeddingConfigGetResponseMessage,
  EmbeddingConfigSetCommand,
  EmbeddingConfigSetResponseMessage,
  EmbeddingConnectCommand,
  EmbeddingConnectResponseMessage,
  EmbeddingDeviceCommand,
  EmbeddingDeviceResponseMessage,
  EmbeddingDeviceTestCommand,
  EmbeddingDeviceTestResponseMessage,
  EmbeddingDisableCommand,
  EmbeddingDisableResponseMessage,
  EmbeddingEnableCommand,
  EmbeddingEnableResponseMessage,
  EmbeddingProfileDeleteCommand,
  EmbeddingProfileDeleteResponseMessage,
  EmbeddingProfilePinCommand,
  EmbeddingProfilePinResponseMessage,
  EmbeddingProfileSelectCommand,
  EmbeddingProfileSelectResponseMessage,
  EmbeddingProfilesListCommand,
  EmbeddingProfilesListResponseMessage,
  EmbeddingSpaceResetCommand,
  EmbeddingSpaceResetResponseMessage,
  EmbeddingStatusCommand,
  EmbeddingStatusResponseMessage,
  GetDreamSettingsCommand,
  GetDreamSettingsResponseMessage,
  HooksConfigGetCommand,
  HooksConfigGetResponseMessage,
  HooksConfigSetCommand,
  HooksConfigSetResponseMessage,
  McpServersGetCommand,
  McpServersGetResponseMessage,
  McpServersSetCommand,
  McpServersSetResponseMessage,
  MemoryRemotePushCommand,
  MemoryRemotePushResponseMessage,
  MemoryRemoteSetCommand,
  MemoryRemoteSetResponseMessage,
  MemoryRemoteStatusCommand,
  MemoryRemoteStatusResponseMessage,
  MemoryRemoteUnsetCommand,
  MemoryRemoteUnsetResponseMessage,
  MessageSearchCommand,
  MessageSearchResponseMessage,
  RecallBuildCommand,
  RecallBuildResponseMessage,
  RecallNowCommand,
  RecallNowResponseMessage,
  RecallSettingsGetCommand,
  RecallSettingsGetResponseMessage,
  RecallSettingsSetCommand,
  RecallSettingsSetResponseMessage,
  ResetMemfsCommand,
  ResetMemfsResponseMessage,
  SetDreamSettingsCommand,
  SetDreamSettingsResponseMessage,
  SyncMemfsCommand,
  SyncMemfsResponseMessage,
  TopicIndexCommand,
  TopicIndexResponseMessage,
  TopicListCommand,
  TopicListResponseMessage,
  TopicMarkCommand,
  TopicMarkResponseMessage,
  UsageAggregateCommand,
  UsageAggregateResponseMessage,
  WorkflowExecutionsListCommand,
  WorkflowExecutionsListResponseMessage,
  WsProtocolMessage,
} from "./types/app-server-protocol";

/**
 * Stable answer for a command this client has no family wrapper for.
 *
 * The `code: sentence` shape follows the listener's protocol-error convention
 * (`not_supported:` in `COMPACTION_LOCAL_BACKEND_REQUIRED_TEXT`,
 * `prepare_expired:` in the pending-preview store): a machine-readable prefix,
 * then copy. It is exported so callers and tests pin it — a wording change is a
 * compatibility change, not a copy edit.
 */
export const APP_SERVER_UNKNOWN_FAMILY_TEXT =
  "not_implemented: this app-server client has no wrapper for the requested command";

export const APP_SERVER_UNKNOWN_FAMILY_CODE = "not_implemented";

/** Rejection for a family command outside {@link FAMILY_COMMAND_TYPES}. */
export class AppServerUnknownFamilyError extends Error {
  readonly code: string = APP_SERVER_UNKNOWN_FAMILY_CODE;
  readonly commandType: string;

  constructor(commandType: string) {
    super(`${APP_SERVER_UNKNOWN_FAMILY_TEXT} (received "${commandType}")`);
    this.name = "AppServerUnknownFamilyError";
    this.commandType = commandType;
  }
}

/**
 * Every discriminant the wrappers below send. Adding a wrapper means adding its
 * discriminant here; a miss is not silent — {@link requestFamilyCommand} rejects
 * it and the wrapper's own correlation test goes red.
 */
const FAMILY_COMMAND_TYPES: ReadonlySet<string> = new Set([
  // cron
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
  // dream
  "dream_status",
  "dream_run",
  "get_dream_settings",
  "set_dream_settings",
  "dream_note_append",
  "dream_notes_list",
  "dream_note_remove",
  "dream_notes_clear",
  // compaction
  "compaction_prepare",
  "compaction_commit",
  "compaction_cancel",
  // usage
  "usage_aggregate",
  // recall maintenance
  "recall_build",
  "recall_now",
  // memfs maintenance
  "disable_memfs",
  "sync_memfs",
  "reset_memfs",
  // hooks configuration
  "hooks_config_get",
  "hooks_config_set",
  // local MCP configuration
  "mcp_servers_get",
  "mcp_servers_set",
  // memory repository remote
  "memory_remote_set",
  "memory_remote_unset",
  "memory_remote_status",
  "memory_remote_push",
  // embedding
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
  // M1 additive families
  "context_pending",
  "topic_index",
  "topic_list",
  "topic_mark",
  // 0.7.0 batch 2
  "message_search",
  "recall_settings_get",
  "recall_settings_set",
  "agent_personality_apply",
  // read-only workflow run listing
  "workflow_executions_list",
]);

export function isAppServerFamilyCommandType(commandType: string): boolean {
  return FAMILY_COMMAND_TYPES.has(commandType);
}

export abstract class AppServerClientFamilies {
  /**
   * Typed request seam shared by every family wrapper. `AppServerClient`
   * implements it: it owns request-id allocation and response correlation, so
   * the wrappers below stay one discriminant each.
   */
  abstract requestCommand<TMessage extends WsProtocolMessage>(
    command: AppServerCommandBody,
    expectedType: TMessage["type"],
    options?: AppServerFamilyCommandOptions<TMessage>,
  ): Promise<TMessage>;

  /**
   * Catch-all send used by every family wrapper below.
   *
   * The wrappers are the only place that knows which discriminants this client
   * implements. A caller holding a raw/untyped command (a newer family, a
   * script, a test) would otherwise hand it to {@link requestCommand} and wait
   * for a response that can never correlate; only the socket timeout would end
   * that wait. This seam answers an unsupported family immediately with a
   * stable error, and keeps {@link FAMILY_COMMAND_TYPES} honest: a wrapper that
   * forgot to register its discriminant stops working, which the family suites
   * notice.
   */
  requestFamilyCommand<TMessage extends WsProtocolMessage>(
    command: AppServerCommandBody,
    expectedType: TMessage["type"],
    options: AppServerFamilyCommandOptions<TMessage> = {},
  ): Promise<TMessage> {
    const commandType: string = command.type;
    if (!isAppServerFamilyCommandType(commandType)) {
      return Promise.reject(new AppServerUnknownFamilyError(commandType));
    }
    return this.requestCommand<TMessage>(command, expectedType, options);
  }

  // ── M5-A additive families: cron, dream, compaction, usage ─────────

  cronList(
    command: AppServerFamilyCommandBody<CronListCommand> = {},
    options: AppServerFamilyCommandOptions<CronListResponseMessage> = {},
  ): Promise<CronListResponseMessage> {
    return this.requestFamilyCommand<CronListResponseMessage>(
      { type: "cron_list", ...command },
      "cron_list_response",
      options,
    );
  }

  cronGet(
    command: AppServerFamilyCommandBody<CronGetCommand>,
    options: AppServerFamilyCommandOptions<CronGetResponseMessage> = {},
  ): Promise<CronGetResponseMessage> {
    return this.requestFamilyCommand<CronGetResponseMessage>(
      { type: "cron_get", ...command },
      "cron_get_response",
      options,
    );
  }

  cronAdd(
    command: AppServerFamilyCommandBody<CronAddCommand>,
    options: AppServerFamilyCommandOptions<CronAddResponseMessage> = {},
  ): Promise<CronAddResponseMessage> {
    return this.requestFamilyCommand<CronAddResponseMessage>(
      { type: "cron_add", ...command },
      "cron_add_response",
      options,
    );
  }

  cronUpdate(
    command: AppServerFamilyCommandBody<CronUpdateCommand>,
    options: AppServerFamilyCommandOptions<CronUpdateResponseMessage> = {},
  ): Promise<CronUpdateResponseMessage> {
    return this.requestFamilyCommand<CronUpdateResponseMessage>(
      { type: "cron_update", ...command },
      "cron_update_response",
      options,
    );
  }

  cronDelete(
    command: AppServerFamilyCommandBody<CronDeleteCommand>,
    options: AppServerFamilyCommandOptions<CronDeleteResponseMessage> = {},
  ): Promise<CronDeleteResponseMessage> {
    return this.requestFamilyCommand<CronDeleteResponseMessage>(
      { type: "cron_delete", ...command },
      "cron_delete_response",
      options,
    );
  }

  cronDeleteAll(
    command: AppServerFamilyCommandBody<CronDeleteAllCommand>,
    options: AppServerFamilyCommandOptions<CronDeleteAllResponseMessage> = {},
  ): Promise<CronDeleteAllResponseMessage> {
    return this.requestFamilyCommand<CronDeleteAllResponseMessage>(
      { type: "cron_delete_all", ...command },
      "cron_delete_all_response",
      options,
    );
  }

  cronRuns(
    command: AppServerFamilyCommandBody<CronRunsCommand>,
    options: AppServerFamilyCommandOptions<CronRunsResponseMessage> = {},
  ): Promise<CronRunsResponseMessage> {
    return this.requestFamilyCommand<CronRunsResponseMessage>(
      { type: "cron_runs", ...command },
      "cron_runs_response",
      options,
    );
  }

  cronTrigger(
    command: AppServerFamilyCommandBody<CronTriggerCommand>,
    options: AppServerFamilyCommandOptions<CronTriggerResponseMessage> = {},
  ): Promise<CronTriggerResponseMessage> {
    return this.requestFamilyCommand<CronTriggerResponseMessage>(
      { type: "cron_trigger", ...command },
      "cron_trigger_response",
      options,
    );
  }

  cronPause(
    command: AppServerFamilyCommandBody<CronPauseCommand>,
    options: AppServerFamilyCommandOptions<CronPauseResponseMessage> = {},
  ): Promise<CronPauseResponseMessage> {
    return this.requestFamilyCommand<CronPauseResponseMessage>(
      { type: "cron_pause", ...command },
      "cron_pause_response",
      options,
    );
  }

  cronResume(
    command: AppServerFamilyCommandBody<CronResumeCommand>,
    options: AppServerFamilyCommandOptions<CronResumeResponseMessage> = {},
  ): Promise<CronResumeResponseMessage> {
    return this.requestFamilyCommand<CronResumeResponseMessage>(
      { type: "cron_resume", ...command },
      "cron_resume_response",
      options,
    );
  }

  dreamStatus(
    command: AppServerFamilyCommandBody<DreamStatusCommand>,
    options: AppServerFamilyCommandOptions<DreamStatusResponseMessage> = {},
  ): Promise<DreamStatusResponseMessage> {
    return this.requestFamilyCommand<DreamStatusResponseMessage>(
      { type: "dream_status", ...command },
      "dream_status_response",
      options,
    );
  }

  dreamRun(
    command: AppServerFamilyCommandBody<DreamRunCommand>,
    options: AppServerFamilyCommandOptions<DreamRunResponseMessage> = {},
  ): Promise<DreamRunResponseMessage> {
    return this.requestFamilyCommand<DreamRunResponseMessage>(
      { type: "dream_run", ...command },
      "dream_run_response",
      options,
    );
  }

  getDreamSettings(
    command: AppServerFamilyCommandBody<GetDreamSettingsCommand>,
    options: AppServerFamilyCommandOptions<GetDreamSettingsResponseMessage> = {},
  ): Promise<GetDreamSettingsResponseMessage> {
    return this.requestFamilyCommand<GetDreamSettingsResponseMessage>(
      { type: "get_dream_settings", ...command },
      "get_dream_settings_response",
      options,
    );
  }

  setDreamSettings(
    command: AppServerFamilyCommandBody<SetDreamSettingsCommand>,
    options: AppServerFamilyCommandOptions<SetDreamSettingsResponseMessage> = {},
  ): Promise<SetDreamSettingsResponseMessage> {
    return this.requestFamilyCommand<SetDreamSettingsResponseMessage>(
      { type: "set_dream_settings", ...command },
      "set_dream_settings_response",
      options,
    );
  }

  dreamNoteAppend(
    command: AppServerFamilyCommandBody<DreamNoteAppendCommand>,
    options: AppServerFamilyCommandOptions<DreamNoteAppendResponseMessage> = {},
  ): Promise<DreamNoteAppendResponseMessage> {
    return this.requestFamilyCommand<DreamNoteAppendResponseMessage>(
      { type: "dream_note_append", ...command },
      "dream_note_append_response",
      options,
    );
  }

  dreamNotesList(
    command: AppServerFamilyCommandBody<DreamNotesListCommand>,
    options: AppServerFamilyCommandOptions<DreamNotesListResponseMessage> = {},
  ): Promise<DreamNotesListResponseMessage> {
    return this.requestFamilyCommand<DreamNotesListResponseMessage>(
      { type: "dream_notes_list", ...command },
      "dream_notes_list_response",
      options,
    );
  }

  dreamNoteRemove(
    command: AppServerFamilyCommandBody<DreamNoteRemoveCommand>,
    options: AppServerFamilyCommandOptions<DreamNoteRemoveResponseMessage> = {},
  ): Promise<DreamNoteRemoveResponseMessage> {
    return this.requestFamilyCommand<DreamNoteRemoveResponseMessage>(
      { type: "dream_note_remove", ...command },
      "dream_note_remove_response",
      options,
    );
  }

  dreamNotesClear(
    command: AppServerFamilyCommandBody<DreamNotesClearCommand>,
    options: AppServerFamilyCommandOptions<DreamNotesClearResponseMessage> = {},
  ): Promise<DreamNotesClearResponseMessage> {
    return this.requestFamilyCommand<DreamNotesClearResponseMessage>(
      { type: "dream_notes_clear", ...command },
      "dream_notes_clear_response",
      options,
    );
  }

  compactionPrepare(
    command: AppServerFamilyCommandBody<CompactionPrepareCommand>,
    options: AppServerFamilyCommandOptions<CompactionPrepareResponseMessage> = {},
  ): Promise<CompactionPrepareResponseMessage> {
    return this.requestFamilyCommand<CompactionPrepareResponseMessage>(
      { type: "compaction_prepare", ...command },
      "compaction_prepare_response",
      options,
    );
  }

  compactionCommit(
    command: AppServerFamilyCommandBody<CompactionCommitCommand>,
    options: AppServerFamilyCommandOptions<CompactionCommitResponseMessage> = {},
  ): Promise<CompactionCommitResponseMessage> {
    return this.requestFamilyCommand<CompactionCommitResponseMessage>(
      { type: "compaction_commit", ...command },
      "compaction_commit_response",
      options,
    );
  }

  compactionCancel(
    command: AppServerFamilyCommandBody<CompactionCancelCommand>,
    options: AppServerFamilyCommandOptions<CompactionCancelResponseMessage> = {},
  ): Promise<CompactionCancelResponseMessage> {
    return this.requestFamilyCommand<CompactionCancelResponseMessage>(
      { type: "compaction_cancel", ...command },
      "compaction_cancel_response",
      options,
    );
  }

  usageAggregate(
    command: AppServerFamilyCommandBody<UsageAggregateCommand>,
    options: AppServerFamilyCommandOptions<UsageAggregateResponseMessage> = {},
  ): Promise<UsageAggregateResponseMessage> {
    return this.requestFamilyCommand<UsageAggregateResponseMessage>(
      { type: "usage_aggregate", ...command },
      "usage_aggregate_response",
      options,
    );
  }

  // ── 0.7.0 batch 2: P-10 / P-11 / P-13 ─────────────────────────────

  /**
   * Search messages across conversations (P-10).
   *
   * `search_mode` defaults to `fts` on the listener side because this fork is
   * local-only and the local backend refuses `vector`/`hybrid`. A request with
   * neither `runtime.agent_id` nor `all_agents: true` is refused rather than
   * silently scanning every agent's transcripts.
   */
  messageSearch(
    command: AppServerFamilyCommandBody<MessageSearchCommand>,
    options: AppServerFamilyCommandOptions<MessageSearchResponseMessage> = {},
  ): Promise<MessageSearchResponseMessage> {
    return this.requestFamilyCommand<MessageSearchResponseMessage>(
      { type: "message_search", ...command },
      "message_search_response",
      options,
    );
  }

  /** Read the passive-recall knobs (P-11). */
  recallSettingsGet(
    command: AppServerFamilyCommandBody<RecallSettingsGetCommand>,
    options: AppServerFamilyCommandOptions<RecallSettingsGetResponseMessage> = {},
  ): Promise<RecallSettingsGetResponseMessage> {
    return this.requestFamilyCommand<RecallSettingsGetResponseMessage>(
      { type: "recall_settings_get", ...command },
      "recall_settings_get_response",
      options,
    );
  }

  /**
   * Write one or more passive-recall knobs (P-11).
   *
   * All-or-nothing: an invalid value rejects the whole patch and writes nothing.
   * Safe to call with an empty `patch` (idempotent no-op returning the snapshot).
   */
  recallSettingsSet(
    command: AppServerFamilyCommandBody<RecallSettingsSetCommand>,
    options: AppServerFamilyCommandOptions<RecallSettingsSetResponseMessage> = {},
  ): Promise<RecallSettingsSetResponseMessage> {
    return this.requestFamilyCommand<RecallSettingsSetResponseMessage>(
      { type: "recall_settings_set", ...command },
      "recall_settings_set_response",
      options,
    );
  }

  /**
   * Rewrite one agent's memory repo to a built-in personality preset (P-13).
   *
   * Takes an explicit `agent_id` (not a runtime scope): it acts on the named
   * agent, which need not be the caller's. On the normal local-memfs path the
   * rewrite only registers a pending change, so `requires_recompile` is `true`;
   * a failure carries one of five machine-readable `reason` values.
   */
  agentPersonalityApply(
    command: AppServerFamilyCommandBody<AgentPersonalityApplyCommand>,
    options: AppServerFamilyCommandOptions<AgentPersonalityApplyResponseMessage> = {},
  ): Promise<AgentPersonalityApplyResponseMessage> {
    return this.requestFamilyCommand<AgentPersonalityApplyResponseMessage>(
      { type: "agent_personality_apply", ...command },
      "agent_personality_apply_response",
      options,
    );
  }

  // ── F-07 embedding family (D1); the handler is the W2 D2 package ───

  embeddingStatus(
    command: AppServerFamilyCommandBody<EmbeddingStatusCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingStatusResponseMessage> = {},
  ): Promise<EmbeddingStatusResponseMessage> {
    return this.requestFamilyCommand<EmbeddingStatusResponseMessage>(
      { type: "embedding_status", ...command },
      "embedding_status_response",
      options,
    );
  }

  embeddingConnect(
    command: AppServerFamilyCommandBody<EmbeddingConnectCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingConnectResponseMessage> = {},
  ): Promise<EmbeddingConnectResponseMessage> {
    return this.requestFamilyCommand<EmbeddingConnectResponseMessage>(
      { type: "embedding_connect", ...command },
      "embedding_connect_response",
      options,
    );
  }

  embeddingEnable(
    command: AppServerFamilyCommandBody<EmbeddingEnableCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingEnableResponseMessage> = {},
  ): Promise<EmbeddingEnableResponseMessage> {
    return this.requestFamilyCommand<EmbeddingEnableResponseMessage>(
      { type: "embedding_enable", ...command },
      "embedding_enable_response",
      options,
    );
  }

  embeddingDisable(
    command: AppServerFamilyCommandBody<EmbeddingDisableCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingDisableResponseMessage> = {},
  ): Promise<EmbeddingDisableResponseMessage> {
    return this.requestFamilyCommand<EmbeddingDisableResponseMessage>(
      { type: "embedding_disable", ...command },
      "embedding_disable_response",
      options,
    );
  }

  embeddingBuild(
    command: AppServerFamilyCommandBody<EmbeddingBuildCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingBuildResponseMessage> = {},
  ): Promise<EmbeddingBuildResponseMessage> {
    return this.requestFamilyCommand<EmbeddingBuildResponseMessage>(
      { type: "embedding_build", ...command },
      "embedding_build_response",
      options,
    );
  }

  embeddingCancel(
    command: AppServerFamilyCommandBody<EmbeddingCancelCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingCancelResponseMessage> = {},
  ): Promise<EmbeddingCancelResponseMessage> {
    return this.requestFamilyCommand<EmbeddingCancelResponseMessage>(
      { type: "embedding_cancel", ...command },
      "embedding_cancel_response",
      options,
    );
  }

  embeddingProfilesList(
    command: AppServerFamilyCommandBody<EmbeddingProfilesListCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingProfilesListResponseMessage> = {},
  ): Promise<EmbeddingProfilesListResponseMessage> {
    return this.requestFamilyCommand<EmbeddingProfilesListResponseMessage>(
      { type: "embedding_profiles_list", ...command },
      "embedding_profiles_list_response",
      options,
    );
  }

  embeddingProfileSelect(
    command: AppServerFamilyCommandBody<EmbeddingProfileSelectCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingProfileSelectResponseMessage> = {},
  ): Promise<EmbeddingProfileSelectResponseMessage> {
    return this.requestFamilyCommand<EmbeddingProfileSelectResponseMessage>(
      { type: "embedding_profile_select", ...command },
      "embedding_profile_select_response",
      options,
    );
  }

  embeddingProfileDelete(
    command: AppServerFamilyCommandBody<EmbeddingProfileDeleteCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingProfileDeleteResponseMessage> = {},
  ): Promise<EmbeddingProfileDeleteResponseMessage> {
    return this.requestFamilyCommand<EmbeddingProfileDeleteResponseMessage>(
      { type: "embedding_profile_delete", ...command },
      "embedding_profile_delete_response",
      options,
    );
  }

  embeddingProfilePin(
    command: AppServerFamilyCommandBody<EmbeddingProfilePinCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingProfilePinResponseMessage> = {},
  ): Promise<EmbeddingProfilePinResponseMessage> {
    return this.requestFamilyCommand<EmbeddingProfilePinResponseMessage>(
      { type: "embedding_profile_pin", ...command },
      "embedding_profile_pin_response",
      options,
    );
  }

  embeddingConfigGet(
    command: AppServerFamilyCommandBody<EmbeddingConfigGetCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingConfigGetResponseMessage> = {},
  ): Promise<EmbeddingConfigGetResponseMessage> {
    return this.requestFamilyCommand<EmbeddingConfigGetResponseMessage>(
      { type: "embedding_config_get", ...command },
      "embedding_config_get_response",
      options,
    );
  }

  embeddingConfigSet(
    command: AppServerFamilyCommandBody<EmbeddingConfigSetCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingConfigSetResponseMessage> = {},
  ): Promise<EmbeddingConfigSetResponseMessage> {
    return this.requestFamilyCommand<EmbeddingConfigSetResponseMessage>(
      { type: "embedding_config_set", ...command },
      "embedding_config_set_response",
      options,
    );
  }

  embeddingDevice(
    command: AppServerFamilyCommandBody<EmbeddingDeviceCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingDeviceResponseMessage> = {},
  ): Promise<EmbeddingDeviceResponseMessage> {
    return this.requestFamilyCommand<EmbeddingDeviceResponseMessage>(
      { type: "embedding_device", ...command },
      "embedding_device_response",
      options,
    );
  }

  embeddingDeviceTest(
    command: AppServerFamilyCommandBody<EmbeddingDeviceTestCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingDeviceTestResponseMessage> = {},
  ): Promise<EmbeddingDeviceTestResponseMessage> {
    return this.requestFamilyCommand<EmbeddingDeviceTestResponseMessage>(
      { type: "embedding_device_test", ...command },
      "embedding_device_test_response",
      options,
    );
  }

  embeddingSpaceReset(
    command: AppServerFamilyCommandBody<EmbeddingSpaceResetCommand>,
    options: AppServerFamilyCommandOptions<EmbeddingSpaceResetResponseMessage> = {},
  ): Promise<EmbeddingSpaceResetResponseMessage> {
    return this.requestFamilyCommand<EmbeddingSpaceResetResponseMessage>(
      { type: "embedding_space_reset", ...command },
      "embedding_space_reset_response",
      options,
    );
  }

  // ── M1 additive families: context pending, topics ───────────────────

  contextPending(
    command: AppServerFamilyCommandBody<ContextPendingCommand>,
    options: AppServerFamilyCommandOptions<ContextPendingResponseMessage> = {},
  ): Promise<ContextPendingResponseMessage> {
    return this.requestFamilyCommand<ContextPendingResponseMessage>(
      { type: "context_pending", ...command },
      "context_pending_response",
      options,
    );
  }

  topicList(
    command: AppServerFamilyCommandBody<TopicListCommand>,
    options: AppServerFamilyCommandOptions<TopicListResponseMessage> = {},
  ): Promise<TopicListResponseMessage> {
    return this.requestFamilyCommand<TopicListResponseMessage>(
      { type: "topic_list", ...command },
      "topic_list_response",
      options,
    );
  }

  topicMark(
    command: AppServerFamilyCommandBody<TopicMarkCommand>,
    options: AppServerFamilyCommandOptions<TopicMarkResponseMessage> = {},
  ): Promise<TopicMarkResponseMessage> {
    return this.requestFamilyCommand<TopicMarkResponseMessage>(
      { type: "topic_mark", ...command },
      "topic_mark_response",
      options,
    );
  }

  /**
   * Read the agent-wide derived topic index (`/topic list --all`).
   *
   * The agent-scoped counterpart of {@link topicList}: one page of markers across
   * every (non-hidden) conversation, with a keyset cursor for the next page.
   */
  topicIndex(
    command: AppServerFamilyCommandBody<TopicIndexCommand>,
    options: AppServerFamilyCommandOptions<TopicIndexResponseMessage> = {},
  ): Promise<TopicIndexResponseMessage> {
    return this.requestFamilyCommand<TopicIndexResponseMessage>(
      { type: "topic_index", ...command },
      "topic_index_response",
      options,
    );
  }

  // ── Passive-recall maintenance ─────────────────────────────────────

  /** Re-index the agent's conversation corpus (`/recall build`). */
  recallBuild(
    command: AppServerFamilyCommandBody<RecallBuildCommand>,
    options: AppServerFamilyCommandOptions<RecallBuildResponseMessage> = {},
  ): Promise<RecallBuildResponseMessage> {
    return this.requestFamilyCommand<RecallBuildResponseMessage>(
      { type: "recall_build", ...command },
      "recall_build_response",
      options,
    );
  }

  /** Run the manual probe and read its structured passages (`/recall now`). */
  recallNow(
    command: AppServerFamilyCommandBody<RecallNowCommand>,
    options: AppServerFamilyCommandOptions<RecallNowResponseMessage> = {},
  ): Promise<RecallNowResponseMessage> {
    return this.requestFamilyCommand<RecallNowResponseMessage>(
      { type: "recall_now", ...command },
      "recall_now_response",
      options,
    );
  }

  // ── Local MemFS maintenance ────────────────────────────────────────

  /** Turn the per-agent MemFS setting off, keeping files and git history. */
  disableMemfs(
    command: AppServerFamilyCommandBody<DisableMemfsCommand>,
    options: AppServerFamilyCommandOptions<DisableMemfsResponseMessage> = {},
  ): Promise<DisableMemfsResponseMessage> {
    return this.requestFamilyCommand<DisableMemfsResponseMessage>(
      { type: "disable_memfs", ...command },
      "disable_memfs_response",
      options,
    );
  }

  /** Validate the local memory repository, creating it when it is missing. */
  syncMemfs(
    command: AppServerFamilyCommandBody<SyncMemfsCommand>,
    options: AppServerFamilyCommandOptions<SyncMemfsResponseMessage> = {},
  ): Promise<SyncMemfsResponseMessage> {
    return this.requestFamilyCommand<SyncMemfsResponseMessage>(
      { type: "sync_memfs", ...command },
      "sync_memfs_response",
      options,
    );
  }

  /** Back up the memory tree, then replace it with a fresh repository. */
  resetMemfs(
    command: AppServerFamilyCommandBody<ResetMemfsCommand>,
    options: AppServerFamilyCommandOptions<ResetMemfsResponseMessage> = {},
  ): Promise<ResetMemfsResponseMessage> {
    return this.requestFamilyCommand<ResetMemfsResponseMessage>(
      { type: "reset_memfs", ...command },
      "reset_memfs_response",
      options,
    );
  }

  // ── Memory repository remote ───────────────────────────────────────

  /** Configure the optional extra git remote for an agent's memory repository. */
  memoryRemoteSet(
    command: AppServerFamilyCommandBody<MemoryRemoteSetCommand>,
    options: AppServerFamilyCommandOptions<MemoryRemoteSetResponseMessage> = {},
  ): Promise<MemoryRemoteSetResponseMessage> {
    return this.requestFamilyCommand<MemoryRemoteSetResponseMessage>(
      { type: "memory_remote_set", ...command },
      "memory_remote_set_response",
      options,
    );
  }

  /** Remove the configured memory-repository remote. */
  memoryRemoteUnset(
    command: AppServerFamilyCommandBody<MemoryRemoteUnsetCommand>,
    options: AppServerFamilyCommandOptions<MemoryRemoteUnsetResponseMessage> = {},
  ): Promise<MemoryRemoteUnsetResponseMessage> {
    return this.requestFamilyCommand<MemoryRemoteUnsetResponseMessage>(
      { type: "memory_remote_unset", ...command },
      "memory_remote_unset_response",
      options,
    );
  }

  /** Read the configured remote and the tail of the push log. */
  memoryRemoteStatus(
    command: AppServerFamilyCommandBody<MemoryRemoteStatusCommand>,
    options: AppServerFamilyCommandOptions<MemoryRemoteStatusResponseMessage> = {},
  ): Promise<MemoryRemoteStatusResponseMessage> {
    return this.requestFamilyCommand<MemoryRemoteStatusResponseMessage>(
      { type: "memory_remote_status", ...command },
      "memory_remote_status_response",
      options,
    );
  }

  /** Push the memory repository now and read the summarised result. */
  memoryRemotePush(
    command: AppServerFamilyCommandBody<MemoryRemotePushCommand>,
    options: AppServerFamilyCommandOptions<MemoryRemotePushResponseMessage> = {},
  ): Promise<MemoryRemotePushResponseMessage> {
    return this.requestFamilyCommand<MemoryRemotePushResponseMessage>(
      { type: "memory_remote_push", ...command },
      "memory_remote_push_response",
      options,
    );
  }

  // ── Hooks configuration ───────────────────────────────────────────

  /** Read one stored hooks layer (`user`, `project` or `project-local`). */
  hooksConfigGet(
    command: AppServerFamilyCommandBody<HooksConfigGetCommand>,
    options: AppServerFamilyCommandOptions<HooksConfigGetResponseMessage> = {},
  ): Promise<HooksConfigGetResponseMessage> {
    return this.requestFamilyCommand<HooksConfigGetResponseMessage>(
      { type: "hooks_config_get", ...command },
      "hooks_config_get_response",
      options,
    );
  }

  /** Replace one stored hooks layer; saving never runs a hook. */
  hooksConfigSet(
    command: AppServerFamilyCommandBody<HooksConfigSetCommand>,
    options: AppServerFamilyCommandOptions<HooksConfigSetResponseMessage> = {},
  ): Promise<HooksConfigSetResponseMessage> {
    return this.requestFamilyCommand<HooksConfigSetResponseMessage>(
      { type: "hooks_config_set", ...command },
      "hooks_config_set_response",
      options,
    );
  }

  // ── Local MCP configuration ───────────────────────────────────────

  /** Read one agent's configured MCP servers. */
  mcpServersGet(
    command: AppServerFamilyCommandBody<McpServersGetCommand>,
    options: AppServerFamilyCommandOptions<McpServersGetResponseMessage> = {},
  ): Promise<McpServersGetResponseMessage> {
    return this.requestFamilyCommand<McpServersGetResponseMessage>(
      { type: "mcp_servers_get", ...command },
      "mcp_servers_get_response",
      options,
    );
  }

  /** Replace one agent's configured MCP servers. */
  mcpServersSet(
    command: AppServerFamilyCommandBody<McpServersSetCommand>,
    options: AppServerFamilyCommandOptions<McpServersSetResponseMessage> = {},
  ): Promise<McpServersSetResponseMessage> {
    return this.requestFamilyCommand<McpServersSetResponseMessage>(
      { type: "mcp_servers_set", ...command },
      "mcp_servers_set_response",
      options,
    );
  }

  // ── Workflow run listing (read-only) ───────────────────────────────

  /**
   * List the retained workflow runs of one conversation.
   *
   * Read-only on purpose: the registry keeps a finished run for a few minutes
   * and this wrapper only reads it. `retention_ms` on the reply says how long,
   * so a page can explain an empty list instead of implying "never ran".
   */
  workflowExecutionsList(
    command: AppServerFamilyCommandBody<WorkflowExecutionsListCommand>,
    options: AppServerFamilyCommandOptions<WorkflowExecutionsListResponseMessage> = {},
  ): Promise<WorkflowExecutionsListResponseMessage> {
    return this.requestFamilyCommand<WorkflowExecutionsListResponseMessage>(
      { type: "workflow_executions_list", ...command },
      "workflow_executions_list_response",
      options,
    );
  }
}
