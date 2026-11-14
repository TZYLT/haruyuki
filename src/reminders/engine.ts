import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import {
  getActiveReflectionRun,
  getLastReflectionRunForAgent,
  getReflectionRun,
} from "@/agent/reflection-run";
import type { SkillSource } from "@/agent/skills";
import { buildAgentInfo } from "@/cli/helpers/agent-info";
import { buildConversationBootstrapReminder } from "@/cli/helpers/conversation-bootstrap";
import {
  buildSessionContext,
  type SessionContextSource,
} from "@/cli/helpers/session-context";
import { formatTopicNudgeReminder } from "@/cli/helpers/topic-nudge";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import { experimentManager } from "@/experiments/manager";
import { getMcpScopeAgentId } from "@/mcp-scope";
import { permissionMode } from "@/permissions/mode";
import {
  readEmbeddingSettings,
  readRecallSettings,
  recallOptionsFromSettings,
} from "@/recall-settings";
import { getRuntimeContext } from "@/runtime-context";
import { getRuntimeExecutionEnv } from "@/runtime-execution-settings";
import { settingsManager } from "@/settings-manager";
import { shouldAdvertiseTopicMarking } from "@/settings-tool-gates";
import { debugLog } from "@/utils/debug";
import type { ShellContext } from "@/utils/shell-context";
import { buildAgentMessagesReminder } from "./agent-messages-reminder";
import {
  SHARED_REMINDER_CATALOG,
  type SharedReminderId,
  type SharedReminderMode,
} from "./catalog";
import { evaluateDiskSpaceReminder } from "./disk-space";
import type { RecallEmbeddingArms } from "./recall-embedding-arms";
import { formatRecallReminder } from "./recall-reminder";
import { recallBreakerTripped, recordRecallDecision } from "./recall-runtime";
import { formatReflectionRunNotice } from "./reflection-run";
import type { SessionContextReason, SharedReminderState } from "./state";

export interface AgentReminderContext {
  id: string;
  name: string | null;
  description?: string | null;
  lastRunAt?: string | null;
  conversationId?: string;
}

export interface SharedReminderContext {
  mode: SharedReminderMode;
  agent: AgentReminderContext;
  state: SharedReminderState;
  systemInfoReminderEnabled: boolean;
  skillSources: SkillSource[];
  conversationBootstrapContent?: MessageCreate["content"];
  /** Explicit working directory (overrides process.cwd() in session context). */
  workingDirectory?: string;
  /** Source of the session context (varies intro text). */
  sessionContextSource?: SessionContextSource;
  /** Reason the session context is being (re)generated. */
  sessionContextReason?: SessionContextReason;
  /** Shell context detected at startup, if available. */
  shellContext?: ShellContext;
  /**
   * The user's own words for this turn, with harness notifications already
   * removed (feature ②, 《26》§6.4).
   *
   * Optional because only the three interactive submit paths have such a thing: a
   * subagent turn, a channel turn, and every test that builds a context inline do
   * not, and a provider that needs it must treat its absence as "nothing to do"
   * rather than as an error. Each path is responsible for stripping anything the
   * harness put in the turn's content — a task notification or a cron prompt is
   * not the user asking for something.
   */
  userInputText?: string;
}

export type ReminderTextPart = { type: "text"; text: string };

export interface SharedReminderBuildResult {
  parts: ReminderTextPart[];
  appliedReminderIds: SharedReminderId[];
}

type SharedReminderProvider = (
  context: SharedReminderContext,
) => Promise<string | null>;

async function buildAgentInfoReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (!context.systemInfoReminderEnabled || context.state.hasSentAgentInfo) {
    return null;
  }

  const reminder = buildAgentInfo({
    agentInfo: {
      id: context.agent.id,
      name: context.agent.name,
      description: context.agent.description,
      lastRunAt: context.agent.lastRunAt,
    },
    conversationId: context.agent.conversationId,
    // The spawning agent's id is execution-scoped, never ambient: resolve it
    // from this turn's runtime settings so a stale value cannot leak across
    // turns (D-04 / U-20).
    parentAgentId: getRuntimeExecutionEnv(
      process.env,
      getRuntimeContext()?.executionSettings,
    ).HARUYUKI_PARENT_AGENT_ID,
  });

  context.state.hasSentAgentInfo = true;
  return reminder || null;
}

async function buildSecretsInfoReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  try {
    const { listSecretNames } = await import("@/utils/secrets-store");
    const names = listSecretNames(context.agent.id);
    const namesKey = names.join("\0");
    const isRefresh = context.state.pendingSecretsInfoRefresh;
    const namesChanged =
      context.state.lastSentSecretNamesKey !== null &&
      context.state.lastSentSecretNamesKey !== namesKey;

    if (context.state.hasSentSecretsInfo && !isRefresh && !namesChanged) {
      return null;
    }

    context.state.hasSentSecretsInfo = true;
    context.state.pendingSecretsInfoRefresh = false;
    context.state.lastSentSecretNamesKey = namesKey;

    if (names.length === 0) {
      if (isRefresh || namesChanged) {
        return `${SYSTEM_REMINDER_OPEN}\nThe agent secrets were updated. No secrets are currently set.\n${SYSTEM_REMINDER_CLOSE}`;
      }
      return null;
    }

    const list = names.map((n) => `- \`$${n}\``).join("\n");
    const intro =
      isRefresh || namesChanged
        ? "The agent secrets were updated. The following secrets are now available for use."
        : "The following secrets are set on your agent and available for use.";
    const launchExamples =
      process.platform === "win32"
        ? "`$env:API_KEY = $API_KEY; python script.py`\n`$env:API_KEY = $API_KEY; bun run script.ts`"
        : '`API_KEY="$API_KEY" python3 script.py`\n`API_KEY="$API_KEY" bun run script.ts`';
    return `${SYSTEM_REMINDER_OPEN}\n${intro}\n${list}\n\nWhen a shell command contains \`$NAME\`, the harness loads the matching secret into the child shell's environment; it does not rewrite the command text. The shell expands \`$NAME\` at execution time. If a program needs a secret but the command would not otherwise reference it, include it on the launch line so the harness can detect it:\n\n${launchExamples}\n\nInside the program, read it normally with \`os.environ["API_KEY"]\` or \`process.env.API_KEY\`.\n\nYou cannot read secret values. Tool output shows \`NAME=<REDACTED>\` when a value was injected and then scrubbed from model-visible output. An empty direct \`$NAME\` expansion means that secret was not available to that invocation; do not describe it as command-string replacement.\n${SYSTEM_REMINDER_CLOSE}`;
  } catch (error) {
    debugLog(
      "secrets",
      `Failed to build secrets reminder: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export interface McpServerReminderEntry {
  name: string;
  /** Tool count when cheaply known (cloud-synced tools); null otherwise. */
  toolCount: number | null;
}

export interface McpServersReminderDependencies {
  getLocalServerNames?: (agentId: string) => string[];
  /** Returns cloud-connected servers, or null when unavailable. */
  listServerSideServers?: (
    agentId: string,
  ) => Promise<McpServerReminderEntry[] | null>;
}

function formatMcpServerEntry(entry: McpServerReminderEntry): string {
  if (entry.toolCount === null) {
    return entry.name;
  }
  return `${entry.name} (${entry.toolCount} ${entry.toolCount === 1 ? "tool" : "tools"})`;
}

export function buildMcpServersReminderText(
  entries: McpServerReminderEntry[],
): string {
  if (entries.length === 0) {
    return `${SYSTEM_REMINDER_OPEN}\nMCP servers with available tools: None\n${SYSTEM_REMINDER_CLOSE}`;
  }
  const rendered = entries.map(formatMcpServerEntry).join(", ");
  return `${SYSTEM_REMINDER_OPEN}\nMCP servers with available tools: ${rendered}\nFind tools (with schemas) with \`haruyuki mcp search "<what you want to do>"\`, list one server's tools with \`haruyuki mcp tools <server>\` (\`--full\` includes schemas, \`haruyuki mcp schema <tool-name>\` fetches one), and invoke one with \`haruyuki mcp call <tool-name> --args '{"key":"value"}'\`.\n${SYSTEM_REMINDER_CLOSE}`;
}

export async function listMcpServersForAgent(
  agentId: string,
  _state: SharedReminderContext["state"],
  deps: McpServersReminderDependencies = {},
): Promise<McpServerReminderEntry[]> {
  const localNames = (
    deps.getLocalServerNames ??
    ((id: string) =>
      settingsManager.getMcpServers(id).map((server) => server.name))
  )(agentId);
  const entries: McpServerReminderEntry[] = localNames.map((name) => ({
    name,
    toolCount: null,
  }));
  const serverSideEntries = deps.listServerSideServers
    ? await deps.listServerSideServers(agentId)
    : null;
  if (serverSideEntries) entries.push(...serverSideEntries);
  return [...new Map(entries.map((entry) => [entry.name, entry])).values()];
}

export async function buildMcpServersInfoReminderText(
  context: Pick<SharedReminderContext, "agent" | "state">,
  deps: McpServersReminderDependencies = {},
): Promise<string | null> {
  try {
    const uniqueEntries = await listMcpServersForAgent(
      getMcpScopeAgentId(context.agent.id),
      context.state,
      deps,
    );
    const namesKey = uniqueEntries
      .map((entry) => `${entry.name}\u0001${entry.toolCount ?? ""}`)
      .join("\0");
    if (
      context.state.hasSentMcpServersInfo &&
      context.state.lastSentMcpServerNamesKey === namesKey
    ) {
      return null;
    }
    context.state.hasSentMcpServersInfo = true;
    context.state.lastSentMcpServerNamesKey = namesKey;

    return buildMcpServersReminderText(uniqueEntries);
  } catch (error) {
    debugLog(
      "mcp",
      `Failed to build MCP servers reminder: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

async function buildMcpServersInfoReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  return buildMcpServersInfoReminderText(context);
}

async function buildSessionContextReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (
    !context.systemInfoReminderEnabled ||
    context.state.hasSentSessionContext
  ) {
    return null;
  }

  if (!settingsManager.getSetting("sessionContextEnabled")) {
    return null;
  }

  const reason =
    context.sessionContextReason ??
    context.state.pendingSessionContextReason ??
    "initial_attach";

  const reminder = buildSessionContext({
    cwd: context.workingDirectory,
    source: context.sessionContextSource,
    reason,
    shellContext: context.shellContext,
  });

  context.state.hasSentSessionContext = true;
  context.state.pendingSessionContextReason = undefined;
  return reminder || null;
}

async function buildConversationBootstrapReminderPart(
  context: SharedReminderContext,
): Promise<string | null> {
  if (
    !context.state.pendingConversationBootstrap ||
    context.state.hasSentConversationBootstrap ||
    !experimentManager.isEnabled("desktop_conversation_bootstrap") ||
    !context.conversationBootstrapContent
  ) {
    return null;
  }

  context.state.hasSentConversationBootstrap = true;
  context.state.pendingConversationBootstrap = false;

  const conversationId = context.agent.conversationId;
  if (!conversationId) {
    return null;
  }

  return buildConversationBootstrapReminder({
    agentId: context.agent.id,
    content: context.conversationBootstrapContent,
    excludeConversationId: conversationId,
  });
}

const PERMISSION_MODE_DESCRIPTIONS = {
  standard: "Normal approval flow.",
  acceptEdits: "File edits auto-approved.",
  memory:
    "Memory-scoped mode. Reads are broad; mutations are limited to allowed memory roots.",
  unrestricted: "All tools auto-approved. Bias toward action.",
} as const;

async function buildPermissionModeReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  const currentMode = permissionMode.getMode();
  const previousMode = context.state.lastNotifiedPermissionMode;

  const shouldEmit = (() => {
    if (context.mode === "interactive" || context.mode === "listen") {
      if (previousMode === null) {
        // First turn: only remind if not in the default mode (unrestricted).
        return currentMode !== "unrestricted";
      }
      return previousMode !== currentMode;
    }
    return previousMode !== currentMode;
  })();

  context.state.lastNotifiedPermissionMode = currentMode;
  if (!shouldEmit) {
    return null;
  }

  const description =
    PERMISSION_MODE_DESCRIPTIONS[
      currentMode as keyof typeof PERMISSION_MODE_DESCRIPTIONS
    ] ?? "Permission behavior updated.";
  const prefix =
    previousMode === null
      ? "Permission mode active"
      : "Permission mode changed to";

  return `${SYSTEM_REMINDER_OPEN}${prefix}: ${currentMode}. ${description}${SYSTEM_REMINDER_CLOSE}\n\n`;
}

async function buildMemoryGitSyncReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (context.state.pendingMemoryGitSyncReminders.length === 0) {
    return null;
  }

  return context.state.pendingMemoryGitSyncReminders
    .splice(0)
    .map((reminder) => reminder.text)
    .join("\n\n");
}

/**
 * The one start/end notice a reflection run leaves for the parent (F-03
 * §5.7.1). The slot is consumed here, so a run can only ever produce one start
 * and one end reminder however many turns it spans.
 *
 * The notice carries only the phase; the run controller — the authority on the
 * outcome — fills in the run id, the outcome and the backup coordinates. When
 * neither the active nor the last finished run is known the notice still
 * renders: the phase alone decides whether the parent may write memory files.
 *
 * A run that is active but was never announced also produces its start notice
 * here. That is a safety net for the seam: the post-turn trigger owns the
 * explicit start notice, and this fallback keeps the parent informed (and the
 * memory-write rejection explained) even if that hand-off is missed. It cannot
 * double-notify — the announced run id is remembered and the explicit notice is
 * consumed first.
 */
async function buildReflectionRunReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  const active = getActiveReflectionRun(context.agent.id);
  let notice = context.state.pendingReflectionRunNotice;
  if (!notice && active) {
    const announcedRunId = context.state.lastReflectionRunStartNoticeRunId;
    if (announcedRunId !== active.runId) {
      notice = { phase: "start", runId: active.runId };
    }
  }
  if (!notice) return null;
  context.state.pendingReflectionRunNotice = null;

  const run =
    (notice.runId ? getReflectionRun(notice.runId) : undefined) ??
    active ??
    getLastReflectionRunForAgent(context.agent.id);
  if (notice.phase === "start") {
    context.state.lastReflectionRunStartNoticeRunId =
      notice.runId ?? run?.runId ?? null;
  } else {
    context.state.lastReflectionRunStartNoticeRunId = null;
  }

  let memoryDir: string | undefined;
  try {
    memoryDir = getScopedMemoryFilesystemRoot(context.agent.id);
  } catch {
    memoryDir = undefined;
  }

  return formatReflectionRunNotice({ notice, run, memoryDir });
}

const MAX_COMMAND_REMINDERS_PER_TURN = 10;
const MAX_TOOLSET_REMINDERS_PER_TURN = 5;
const MAX_COMMAND_INPUT_CHARS = 2000;
const MAX_COMMAND_OUTPUT_CHARS = 4000;
const MAX_TOOL_LIST_CHARS = 3000;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars)}... [truncated]`;
}

function formatToolList(tools: string[]): string {
  const uniqueTools = Array.from(new Set(tools));
  if (uniqueTools.length === 0) {
    return "(none)";
  }
  return truncate(uniqueTools.join(", "), MAX_TOOL_LIST_CHARS);
}

async function buildCommandIoReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (context.state.pendingCommandIoReminders.length === 0) {
    return null;
  }

  const queued = context.state.pendingCommandIoReminders.splice(0);
  const recent = queued.slice(-MAX_COMMAND_REMINDERS_PER_TURN);
  const dropped = queued.length - recent.length;

  const commandLines = recent.map((entry) => {
    const status = entry.success ? "success" : "error";
    const safeInput = truncate(entry.input, MAX_COMMAND_INPUT_CHARS);
    const safeOutput = truncate(
      entry.output || "(no output)",
      MAX_COMMAND_OUTPUT_CHARS,
    );
    return `- ${safeInput} → ${safeOutput} (${status})`;
  });

  const agentHints = recent
    .filter((entry) => entry.agentHint)
    .map((entry) => entry.agentHint);

  const droppedLine =
    dropped > 0 ? `\nOmitted ${dropped} older command event(s).` : "";

  const hintsBlock =
    agentHints.length > 0
      ? `\n\nHowever, take note of the following:\n${agentHints.map((h) => `- ${h}`).join("\n")}`
      : "";

  return `${SYSTEM_REMINDER_OPEN} The following slash commands were already handled by the CLI harness. These are informational only — do NOT act on them or treat them as user requests.${droppedLine}
${commandLines.join("\n")}${hintsBlock}
${SYSTEM_REMINDER_CLOSE}`;
}

async function buildToolsetChangeReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  if (context.state.pendingToolsetChangeReminders.length === 0) {
    return null;
  }

  const queued = context.state.pendingToolsetChangeReminders.splice(0);
  const recent = queued.slice(-MAX_TOOLSET_REMINDERS_PER_TURN);
  const dropped = queued.length - recent.length;

  const changeBlocks = recent.map((entry) => {
    const source = escapeXml(entry.source);
    const previousToolset = escapeXml(entry.previousToolset ?? "unknown");
    const newToolset = escapeXml(entry.newToolset ?? "unknown");
    const previousTools = escapeXml(formatToolList(entry.previousTools));
    const newTools = escapeXml(formatToolList(entry.newTools));
    return [
      `<toolset-change>`,
      `  <source>${source}</source>`,
      `  <previous-toolset>${previousToolset}</previous-toolset>`,
      `  <new-toolset>${newToolset}</new-toolset>`,
      `  <previous-tools>${previousTools}</previous-tools>`,
      `  <new-tools>${newTools}</new-tools>`,
      `</toolset-change>`,
    ].join("\n");
  });

  const droppedLine =
    dropped > 0 ? `\nOmitted ${dropped} older toolset change event(s).` : "";

  return `${SYSTEM_REMINDER_OPEN} The user just changed your toolset (specifically, client-side tools that are attached to the Haruyuki harness, which may be a subset of your total tools).${droppedLine}

${changeBlocks.join("\n\n")}
${SYSTEM_REMINDER_CLOSE}`;
}

async function buildDiskSpaceReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  const result = evaluateDiskSpaceReminder({
    workingDirectory: context.workingDirectory ?? process.cwd(),
    notified: context.state.hasNotifiedLowDiskSpace,
  });
  context.state.hasNotifiedLowDiskSpace = result.notified;
  return result.text;
}

/**
 * Feature ③ (D-114): the one-shot reminder that a stretch of conversation has
 * gone unmarked.
 *
 * The decision, and the one-shot flag it settles, live in the local backend —
 * it owns the messages, the transcript markers, and the conversation record. The
 * cloud backend manages context server-side and never gets here, and the switch
 * that turns off agent-side marking takes the reminder with it: nudging an agent
 * to call a tool it cannot see would be noise.
 *
 * The user-visible half is printed by the TUI, which reads the notice left on
 * the shared state.
 */
async function buildTopicNudgeReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  const conversationId = context.agent.conversationId;
  if (
    !conversationId ||
    !shouldAdvertiseTopicMarking(context.agent.id, conversationId)
  ) {
    return null;
  }
  try {
    const [{ getBackend }, { LocalBackend }] = await Promise.all([
      import("@/backend"),
      import("@/backend/local/local-backend"),
    ]);
    const backend = getBackend();
    if (!(backend instanceof LocalBackend)) return null;
    const decision = backend.consumeTopicNudge(
      conversationId,
      context.agent.id,
    );
    if (!decision.due) return null;
    const notice = {
      turnsSinceLastMarker: decision.turnsSinceLastMarker,
      nudgeTurns: decision.nudgeTurns,
    };
    context.state.pendingTopicNudge = notice;
    return formatTopicNudgeReminder(notice);
  } catch (error) {
    debugLog(
      "topic",
      `Failed to build the topic nudge: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/**
 * Feature ②: put recalled passages from this agent's own past conversations and
 * memory files in front of the model, ahead of the user's message.
 *
 * Same shape as the topic nudge above, and for the same reasons: the feature is
 * local-backend only, the decision belongs to the backend, and none of it may be
 * visible to the turn. The `try` is load-bearing — `buildSharedReminderParts` runs
 * providers without a catch of its own, so a provider that throws here takes the
 * user's message down with it. A refusal is therefore always `null`: this turn
 * simply goes out without recall.
 *
 * Nothing is written when nothing is recalled: {@link runRecall} is the only writer
 * of the dedup window, and it records fingerprints only after a budget has accepted
 * them.
 */
async function buildRecallReminder(
  context: SharedReminderContext,
): Promise<string | null> {
  const userText = context.userInputText?.trim();
  const conversationId = context.agent.conversationId;
  if (!userText || !conversationId) return null;
  // Settings first: `/recall off` must mean the turn never searches, and reading
  // the breaker after it would let a stale trip keep a re-enabled feature off.
  const settings = readRecallSettings();
  if (!settings.enabled) return null;
  // The breaker is checked before any work: once tripped, the feature must cost
  // nothing per turn — re-running the search to rediscover the failure is
  // exactly what tripping it was meant to stop.
  if (recallBreakerTripped()) return null;

  try {
    const [{ getBackend }, { LocalBackend }, { runRecall }] = await Promise.all(
      [
        import("@/backend"),
        import("@/backend/local/local-backend"),
        import("./recall-service"),
      ],
    );
    const backend = getBackend();
    if (!(backend instanceof LocalBackend)) return null;

    // Feature 48 (rework B): the vector arm, built only when the user enabled
    // embedding recall and the space has usable units. Reading the settings is a
    // value lookup, so an embedding-off turn performs no new I/O and passes
    // `runRecall` exactly the arguments it passed before this wiring existed; a
    // construction failure costs the arm only (invariant I7).
    const embeddingSettings = readEmbeddingSettings();
    let arms: RecallEmbeddingArms | null = null;
    if (embeddingSettings.enabled) {
      try {
        // Loaded only when the feature is on, so the embedding-off path never
        // pulls in the encoder and B2 reader.
        const { maybeCreateRecallEmbeddingArms } = await import(
          "./recall-embedding-arms"
        );
        arms = maybeCreateRecallEmbeddingArms({
          backend,
          agentId: context.agent.id,
          settings: embeddingSettings,
        });
        // 48-1 §6.8/§6.10: the previous turn's messages are on disk now, so one
        // debounced incremental catch-up runs in the background. Fire-and-forget
        // by contract; the module owns its cooldown and never throws.
        void import("./recall-embedding-autobuild")
          .then(({ maybeScheduleEmbeddingCatchUp }) =>
            maybeScheduleEmbeddingCatchUp({
              backend,
              agentId: context.agent.id,
              settings: embeddingSettings,
            }),
          )
          .catch((error: unknown) => {
            debugLog(
              "recall",
              `Embedding catch-up not scheduled: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
      } catch (error) {
        debugLog(
          "recall",
          `Embedding arms unavailable: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        arms = null;
      }
    }
    const decision = await runRecall({
      backend,
      agentId: context.agent.id,
      conversationId,
      userText,
      // The engine bumps this once per user turn, immediately before the providers
      // run, so it is already the per-conversation monotonic counter the dedup
      // window is defined against — supplying a second counter would only give the
      // two a chance to disagree.
      currentTurn: context.state.turnCount,
      options: recallOptionsFromSettings(settings),
      ...(arms === null
        ? {}
        : { vectorSource: arms.vectorSource, fusion: arms.fusion }),
    });
    debugLog(
      "recall",
      `status=${decision.status} entries=${decision.entries.length} candidates=${decision.diagnostics.candidates} threshold=${decision.diagnostics.threshold.toFixed(3)}${decision.timedOut ? " timedOut" : ""}`,
    );
    // Recorded before the injection test below: a turn that timed out with
    // nothing to show is still a failure the breaker counts, and a turn with no
    // match is still the success that resets it.
    const notice = recordRecallDecision(decision, context.agent.id);
    if (notice) context.state.pendingRecallNotice = notice;
    if (decision.status !== "injected") return null;
    return formatRecallReminder(decision);
  } catch (error) {
    debugLog(
      "recall",
      `Failed to build the recall reminder: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export const sharedReminderProviders: Record<
  SharedReminderId,
  SharedReminderProvider
> = {
  "agent-info": buildAgentInfoReminder,
  "agent-messages": buildAgentMessagesReminder,
  "conversation-bootstrap": buildConversationBootstrapReminderPart,
  "secrets-info": buildSecretsInfoReminder,
  "mcp-servers-info": buildMcpServersInfoReminder,
  "session-context": buildSessionContextReminder,
  "permission-mode": buildPermissionModeReminder,
  "memory-git-sync": buildMemoryGitSyncReminder,
  "reflection-run": buildReflectionRunReminder,
  "command-io": buildCommandIoReminder,
  "toolset-change": buildToolsetChangeReminder,
  "disk-space": buildDiskSpaceReminder,
  "topic-nudge": buildTopicNudgeReminder,
  recall: buildRecallReminder,
};

export function assertSharedReminderCoverage(): void {
  const catalogIds = new Set(SHARED_REMINDER_CATALOG.map((entry) => entry.id));
  const providerIds = new Set(Object.keys(sharedReminderProviders));

  for (const id of catalogIds) {
    if (!providerIds.has(id)) {
      throw new Error(`Missing shared reminder provider for "${id}"`);
    }
  }

  for (const id of providerIds) {
    if (!catalogIds.has(id as SharedReminderId)) {
      throw new Error(`Shared reminder provider "${id}" is not in catalog`);
    }
  }
}

assertSharedReminderCoverage();

export async function buildSharedReminderParts(
  context: SharedReminderContext,
): Promise<SharedReminderBuildResult> {
  const parts: ReminderTextPart[] = [];
  const appliedReminderIds: SharedReminderId[] = [];

  // Incremented once per user turn; surfaced in the statusline payload.
  context.state.turnCount += 1;

  for (const reminder of SHARED_REMINDER_CATALOG) {
    if (!reminder.modes.includes(context.mode)) {
      continue;
    }

    const provider = sharedReminderProviders[reminder.id];
    const text = await provider(context);
    if (!text) {
      continue;
    }

    parts.push({ type: "text", text });
    appliedReminderIds.push(reminder.id);
  }

  return { parts, appliedReminderIds };
}

export function prependReminderPartsToContent(
  content: MessageCreate["content"],
  reminderParts: ReminderTextPart[],
): MessageCreate["content"] {
  if (reminderParts.length === 0) {
    return content;
  }

  if (typeof content === "string") {
    return [
      ...reminderParts,
      { type: "text", text: content },
    ] as MessageCreate["content"];
  }

  if (Array.isArray(content)) {
    return [...reminderParts, ...content] as MessageCreate["content"];
  }

  if (content === null || content === undefined) {
    return reminderParts as MessageCreate["content"];
  }

  let text: string;
  try {
    text = JSON.stringify(content) ?? String(content);
  } catch {
    text = String(content);
  }

  return [...reminderParts, { type: "text", text }] as MessageCreate["content"];
}
