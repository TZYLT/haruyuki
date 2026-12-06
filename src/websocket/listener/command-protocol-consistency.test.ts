/**
 * Union ↔ guard consistency for the app-server inbound protocol (M2 · C-11).
 *
 * §10.7 C-9 of the M1 handover left this hole open: `WsProtocolCommand` and
 * the `parseServerMessage` OR-chain in `protocol-inbound.ts` are two separate
 * lists, and nothing failed when they drifted. A command could be added to the
 * union with no guard (the client sends it, the listener drops it as unknown)
 * or a guard could be added with no union member (the cast at the end of
 * `parseServerMessage` hides it from the compiler). This file makes either
 * drift red.
 *
 * How the two lists are compared:
 *
 * - **Union side, compile time:** `COVERED` is typed
 *   `satisfies Record<WsProtocolCommandType, true>`. A union member without a
 *   line is a `tsc` error; a line without a union member is an excess-property
 *   error. `Object.keys(COVERED)` is therefore the runtime union — this is the
 *   chosen mechanism (the alternative, a runtime table imported by
 *   `protocol_v2.ts`, would have meant editing the pinned contract file).
 * - **Guard side, runtime:** the OR-chain in `parseServerMessage` is read from
 *   source. Every `is*Command(parsed)` in it is looked up in this directory's
 *   guard definitions, and each guard must yield exactly one `type` literal
 *   (read from `value.type === "…"` or a `*Envelope(value, "…")` delegation).
 * - **Forward:** every union discriminant is fed a minimal payload through the
 *   real `parseServerMessage` and must come back as itself, not `null` (the
 *   "unknown message" branch) and not the `__invalid_input` fallback.
 *
 * No exemptions: all 128 discriminants have a constructible minimal
 * payload. Commands that need a nested body say so in `PAYLOAD_OVERRIDES`;
 * nothing here needs a provider call or a live backend, because guards are pure.
 *
 * Mutations this file is a regression for:
 * - comment out one branch of the OR-chain → that command's forward case goes
 *   red ("parsed null") and the guard-side set loses that literal;
 * - add a guard for an unlisted type → the reverse case goes red;
 * - add a member to the union without a guard → `tsc` red (missing `COVERED`
 *   line) and, once the line is added to make it compile, the forward case is
 *   red because `parseServerMessage` returns null.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WsProtocolCommandType } from "@/types/protocol_v2";
import {
  isWriteFileCommand,
  parseServerMessage,
} from "@/websocket/listener/protocol-inbound";

/**
 * One key per union member. The `satisfies` clause is half of the consistency
 * check (see the file header); `Object.keys` is the other half at runtime.
 */
const COVERED = {
  input: true,
  change_device_state: true,
  abort_message: true,
  resume_queue: true,
  sync: true,
  runtime_start: true,
  runtime_external_tools_update: true,
  external_tool_call_response: true,
  terminal_spawn: true,
  terminal_input: true,
  terminal_resize: true,
  terminal_kill: true,
  search_files: true,
  grep_in_files: true,
  list_in_directory: true,
  get_tree: true,
  read_file: true,
  write_file: true,
  watch_file: true,
  unwatch_file: true,
  edit_file: true,
  file_ops: true,
  list_memory: true,
  memory_history: true,
  memory_file_at_ref: true,
  memory_commit_diff: true,
  read_memory_file: true,
  write_memory_file: true,
  delete_memory_file: true,
  enable_memfs: true,
  disable_memfs: true,
  sync_memfs: true,
  reset_memfs: true,
  memory_remote_set: true,
  memory_remote_unset: true,
  memory_remote_status: true,
  memory_remote_push: true,
  list_models: true,
  list_connect_providers: true,
  connect_provider: true,
  disconnect_provider: true,
  chatgpt_usage_read: true,
  update_model: true,
  update_toolset: true,
  cron_list: true,
  cron_add: true,
  cron_get: true,
  cron_runs: true,
  cron_trigger: true,
  cron_pause: true,
  cron_resume: true,
  cron_update: true,
  cron_delete: true,
  cron_delete_all: true,
  skill_enable: true,
  skill_disable: true,
  create_agent: true,
  app_server_info: true,
  agent_list: true,
  agent_retrieve: true,
  agent_create: true,
  agent_update: true,
  agent_delete: true,
  conversation_list: true,
  conversation_delete: true,
  conversation_retrieve: true,
  conversation_create: true,
  conversation_update: true,
  conversation_recompile: true,
  conversation_fork: true,
  conversation_messages_list: true,
  conversation_compact: true,
  set_boot_working_directory: true,
  get_cwd_map: true,
  get_reflection_settings: true,
  set_reflection_settings: true,
  get_experiments: true,
  set_experiment: true,
  channels_list: true,
  channel_accounts_list: true,
  channel_account_create: true,
  channel_account_update: true,
  channel_account_bind: true,
  channel_account_unbind: true,
  channel_account_delete: true,
  channel_account_start: true,
  channel_account_stop: true,
  channel_get_config: true,
  channel_set_config: true,
  channel_start: true,
  channel_stop: true,
  channel_pairings_list: true,
  channel_pairing_bind: true,
  channel_routes_list: true,
  channel_targets_list: true,
  channel_target_bind: true,
  channel_route_remove: true,
  channel_route_update: true,
  execute_command: true,
  remove_queue_item: true,
  launch_subagent: true,
  monitor_stop: true,
  search_branches: true,
  checkout_branch: true,
  secret_list: true,
  secret_apply: true,
  dream_status: true,
  dream_run: true,
  get_dream_settings: true,
  set_dream_settings: true,
  dream_note_append: true,
  dream_notes_list: true,
  dream_note_remove: true,
  dream_notes_clear: true,
  compaction_prepare: true,
  compaction_commit: true,
  compaction_cancel: true,
  embedding_status: true,
  embedding_connect: true,
  embedding_enable: true,
  embedding_disable: true,
  embedding_build: true,
  embedding_cancel: true,
  embedding_profiles_list: true,
  embedding_profile_select: true,
  embedding_profile_delete: true,
  embedding_space_reset: true,
  embedding_profile_pin: true,
  embedding_config_get: true,
  embedding_config_set: true,
  embedding_device: true,
  embedding_device_test: true,
  usage_aggregate: true,
  workflow_executions_list: true,
  hooks_config_get: true,
  hooks_config_set: true,
  mcp_servers_get: true,
  mcp_servers_set: true,
  context_pending: true,
  topic_index: true,
  topic_list: true,
  topic_mark: true,
  message_search: true,
  recall_build: true,
  recall_now: true,
  recall_settings_get: true,
  recall_settings_set: true,
  agent_personality_apply: true,
} satisfies Record<WsProtocolCommandType, true>;

/** The union, as data. Sorted below before comparisons. */
const UNION_TYPES = Object.keys(COVERED) as WsProtocolCommandType[];

/**
 * Envelope fields every command tolerates: guards only read the fields they
 * name, so a shared superset keeps the table to what each command actually
 * requires. `runtime` is a full agent scope because the embedding, dream,
 * subagent and reflection guards demand one.
 */
const SHARED_FIELDS: Readonly<Record<string, unknown>> = {
  request_id: "c11-request",
  agent_id: "c11-agent",
  conversation_id: "c11-conversation",
  task_id: "c11-task",
  prepare_id: "c11-prepare",
  terminal_id: "c11-terminal",
  path: "/tmp/c11",
  runtime: { agent_id: "c11-agent", conversation_id: "c11-conversation" },
};

/**
 * Required fields the shared envelope cannot cover, one entry per command that
 * needs more than `type` + `SHARED_FIELDS`. Every value is a shape the guard
 * accepts, not a realistic request: nothing is dispatched here, only parsed.
 */
const PAYLOAD_OVERRIDES: Partial<
  Record<WsProtocolCommandType, Readonly<Record<string, unknown>>>
> = {
  input: { payload: { kind: "create_message", messages: [] } },
  external_tool_call_response: { error: "c11-error" },
  file_ops: { cg_entries: [], ops: [], source: "c11" },
  runtime_external_tools_update: { updates: [] },
  list_connect_providers: { target: "local" },
  connect_provider: {
    target: "local",
    provider_id: "c11-provider",
    fields: {},
  },
  disconnect_provider: { target: "local", provider_id: "c11-provider" },
  chatgpt_usage_read: { target: "local" },
  update_model: { payload: { model_id: "c11-model" } },
  update_toolset: { toolset_preference: "auto" },
  set_reflection_settings: { settings: { trigger: "off", step_count: 1 } },
  set_experiment: { experiment_id: "artifacts", enabled: true },
  launch_subagent: {
    args: { prompt: "c11-prompt", description: "c11-description" },
  },
  embedding_profile_select: { index: 1 },
  embedding_space_reset: { target: "current" },
  embedding_profile_pin: { pinned: true, index: 1 },
  embedding_config_set: { key: "c11-key", value: "c11-value" },
  channel_accounts_list: { channel_id: "slack" },
  channel_account_create: { channel_id: "slack", account: {} },
  channel_account_update: {
    channel_id: "slack",
    account_id: "c11-account",
    patch: {},
  },
  channel_account_bind: { channel_id: "slack", account_id: "c11-account" },
  channel_account_unbind: { channel_id: "slack", account_id: "c11-account" },
  channel_account_delete: { channel_id: "slack", account_id: "c11-account" },
  channel_account_start: { channel_id: "slack", account_id: "c11-account" },
  channel_account_stop: { channel_id: "slack", account_id: "c11-account" },
  channel_get_config: { channel_id: "slack" },
  channel_set_config: { channel_id: "slack", config: {} },
  channel_start: { channel_id: "slack" },
  channel_stop: { channel_id: "slack" },
  channel_pairings_list: { channel_id: "slack" },
  channel_pairing_bind: { channel_id: "slack", code: "c11-code" },
  channel_routes_list: { channel_id: "slack" },
  channel_targets_list: { channel_id: "slack" },
  channel_target_bind: { channel_id: "slack", target_id: "c11-target" },
  channel_route_remove: { channel_id: "slack", chat_id: "c11-chat" },
  channel_route_update: { channel_id: "slack", chat_id: "c11-chat" },
  change_device_state: { payload: {} },
  terminal_spawn: { cols: 80, rows: 24 },
  terminal_input: { data: "c11-data" },
  terminal_resize: { cols: 80, rows: 24 },
  search_files: { query: "c11-query" },
  grep_in_files: { query: "c11-query" },
  hooks_config_get: { scope: "user" },
  hooks_config_set: { scope: "user", hooks: {} },
  get_tree: { depth: 1 },
  write_file: { content: "c11-content" },
  edit_file: {
    file_path: "/tmp/c11/file.ts",
    old_string: "a",
    new_string: "b",
  },
  memory_file_at_ref: { file_path: "/tmp/c11/memory.md", ref: "HEAD" },
  memory_commit_diff: { sha: "0123456" },
  write_memory_file: { content: "c11-content" },
  memory_remote_set: { url: "https://example.test/memory.git" },
  cron_add: {
    name: "c11-task",
    description: "c11-description",
    cron: "* * * * *",
    recurring: true,
    prompt: "c11-prompt",
  },
  skill_enable: { skill_path: "/tmp/c11/SKILL.md" },
  skill_disable: { name: "c11-skill" },
  create_agent: { personality: "memo" },
  agent_create: { body: {} },
  agent_update: { body: {} },
  conversation_create: { body: {} },
  conversation_update: { body: {} },
  set_boot_working_directory: { cwd: "/tmp/c11" },
  execute_command: { command_id: "c11-command" },
  remove_queue_item: { item_id: "c11-item" },
  monitor_stop: { process_id: "c11-process" },
  search_branches: { query: "c11-query" },
  checkout_branch: { branch: "c11-branch" },
  secret_apply: { set: {}, unset: [] },
  set_dream_settings: { settings: {} },
  dream_note_append: { text: "c11-note" },
  dream_note_remove: { note_id: "c11-note" },
  embedding_connect: { patch: {} },
  topic_mark: { title: "c11-title" },
  // `message_search` is the one command whose guard requires `query`: the shared
  // envelope does not carry it, so the forward case would be refused without
  // this override.
  message_search: { query: "c11-query" },
  recall_now: { query: "c11-query" },
  recall_settings_set: { patch: {} },
  // The guard requires a non-empty `personality`; the preset vocabulary is
  // validated by the handler (a rejected preset must answer
  // `unknown_personality`, not vanish into the parser's null branch).
  agent_personality_apply: { personality: "memo" },
};

const LISTENER_DIRECTORY = fileURLToPath(new URL("./", import.meta.url));
const INBOUND_SOURCE = readFileSync(
  join(LISTENER_DIRECTORY, "protocol-inbound.ts"),
  "utf-8",
);

/** Guards called in `parseServerMessage`'s OR-chain, without the `is` prefix. */
function guardNamesInParseChain(): string[] {
  const start = INBOUND_SOURCE.indexOf("export function parseServerMessage");
  expect(start).toBeGreaterThanOrEqual(0);
  const end = INBOUND_SOURCE.indexOf("\n  } catch {", start);
  expect(end).toBeGreaterThan(start);
  const chain = INBOUND_SOURCE.slice(start, end);
  return [...chain.matchAll(/is([A-Za-z0-9_]+)\(parsed\)/g)].map(
    (match) => match[1] as string,
  );
}

/** Every non-test `.ts` file under `src/websocket/listener/`, recursively. */
function listenerSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) {
      files.push(...listenerSourceFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
}

/** Body of `function is<Name>(`) from the source that defines it. */
function guardBodies(): Map<string, string> {
  const wanted = new Set(guardNamesInParseChain());
  const bodies = new Map<string, string>();
  for (const file of listenerSourceFiles(LISTENER_DIRECTORY)) {
    const source = readFileSync(file, "utf-8");
    for (const match of source.matchAll(
      /(?:export\s+)?function (is[A-Za-z0-9_]+)\s*\(/g,
    )) {
      const name = (match[1] as string).slice(2);
      if (!wanted.has(name)) continue;
      const open = source.indexOf("{", match.index + match[0].length - 1);
      let depth = 0;
      let end = source.length;
      for (let index = open; index < source.length; index++) {
        if (source[index] === "{") depth += 1;
        else if (source[index] === "}") {
          depth -= 1;
          if (depth === 0) {
            end = index + 1;
            break;
          }
        }
      }
      bodies.set(name, source.slice(open, end));
    }
  }
  return bodies;
}

/**
 * The one `type` literal a guard claims. Two shapes cover every guard in the
 * chain: a direct discriminant comparison, or the shared envelope helper the
 * embedding family delegates to (`hasEmbeddingEnvelope(value, "…")`).
 * Throwing rather than asserting keeps the call site a plain expression; the
 * failure message names the guard.
 */
const LITERAL_PATTERNS = [
  /(?:value|command|c|candidate|parsed)\.type\s*[!=]==\s*"([^"]+)"/g,
  /(?:is|has)[A-Za-z0-9_]*Envelope\([^)]*,\s*"([^"]+)"/g,
];

let cachedGuardBodies: Map<string, string> | null = null;

function guardBodiesOnce(): Map<string, string> {
  if (cachedGuardBodies === null) cachedGuardBodies = guardBodies();
  return cachedGuardBodies;
}

function claimOf(guard: string, body: string | undefined): string {
  if (body === undefined) {
    throw new Error(`no guard definition found for is${guard}`);
  }
  const literals = new Set<string>();
  for (const pattern of LITERAL_PATTERNS) {
    for (const match of body.matchAll(pattern))
      literals.add(match[1] as string);
  }
  const claimed = [...literals];
  if (claimed.length !== 1) {
    throw new Error(
      `is${guard} claims ${claimed.length} command types: ${claimed.join(", ") || "(none)"}`,
    );
  }
  return claimed[0] as string;
}

/** Every literal claimed by every guard in the OR-chain. */
function claimedByGuards(): Set<string> {
  const bodies = guardBodiesOnce();
  const claimed = new Set<string>();
  for (const guard of guardNamesInParseChain()) {
    claimed.add(claimOf(guard, bodies.get(guard)));
  }
  return claimed;
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

function payloadFor(type: WsProtocolCommandType): Record<string, unknown> {
  return {
    ...SHARED_FIELDS,
    ...(PAYLOAD_OVERRIDES[type] ?? {}),
    type,
  };
}

describe("union ↔ guard consistency", () => {
  test("the OR-chain scan found the real chain", () => {
    const guards = guardNamesInParseChain();
    // A canary: renaming parseServerMessage must fail here, not vacuously pass.
    expect(guards.length).toBeGreaterThan(100);
    expect(guards).toContain("InputCommand");
    expect(guards).toContain("TopicMarkCommand");
  });

  test("every guard in the chain was located and claims exactly one type", () => {
    const guards = guardNamesInParseChain();
    const bodies = guardBodiesOnce();
    expect(bodies.size).toBe(guards.length);
    for (const guard of guards) claimOf(guard, bodies.get(guard));
  });

  test("every union command is guarded (forward direction)", () => {
    const claimed = claimedByGuards();
    expect(sorted(UNION_TYPES).filter((type) => !claimed.has(type))).toEqual(
      [],
    );
  });

  test("every guarded command is in the union (no orphan guard)", () => {
    const claimed = claimedByGuards();
    const union = new Set<string>(UNION_TYPES);
    expect(sorted(claimed).filter((type) => !union.has(type))).toEqual([]);
  });

  test.each(UNION_TYPES)("%s parses as itself", (type) => {
    const parsed = parseServerMessage(
      Buffer.from(JSON.stringify(payloadFor(type))),
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe(type);
  });

  test("an unlisted command still falls through to the unknown branch", () => {
    // Guards are exact, not prefix-based: the forward cases above would be
    // vacuous if any string came back as a command.
    expect(
      parseServerMessage(
        Buffer.from(
          JSON.stringify({ ...SHARED_FIELDS, type: "not_a_command" }),
        ),
      ),
    ).toBeNull();
  });
});

describe("write_file optional fields (U-28a)", () => {
  const base = {
    type: "write_file",
    path: "/tmp/a",
    content: "aGk=",
    request_id: "r",
  };

  test("accepts the utf8 shape and the base64 shape", () => {
    expect(isWriteFileCommand(base)).toBe(true);
    expect(
      isWriteFileCommand({
        ...base,
        encoding: "base64",
        append: true,
        move_to: "/tmp/b",
      }),
    ).toBe(true);
  });

  test("rejects an unknown encoding or a non-boolean append", () => {
    expect(isWriteFileCommand({ ...base, encoding: "hex" })).toBe(false);
    expect(isWriteFileCommand({ ...base, append: "yes" })).toBe(false);
  });

  test("rejects a non-string move_to", () => {
    expect(isWriteFileCommand({ ...base, move_to: 1 })).toBe(false);
  });
});
