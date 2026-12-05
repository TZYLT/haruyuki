/**
 * Hooks configuration over the app-server protocol.
 *
 * Hooks are three layers of the same shape — user (`~/.haruyuki/settings.json`),
 * project (`<cwd>/.haruyuki/settings.json`) and project-local
 * (`<cwd>/.haruyuki/settings.local.json`) — which the TUI edits in-process
 * (`/config hooks`, `src/hooks/writer.ts`). A desktop client cannot: the engine
 * owns those stores and their in-memory copy. These two commands are the read and
 * write face of exactly that pair of operations.
 *
 * The request names a scope, never a path. The engine resolves it: `user` is the
 * harness home's settings file, and the two project layers are the listener
 * process's own working directory. A client cannot aim a hook write at another
 * directory, which is why no path field exists here.
 *
 * Saving never runs anything: this is configuration, not an execution surface,
 * and no command here previews or test-fires a hook. Deciding whether the host
 * user agreed to a hook that will run is the host UI's job; the engine neither
 * assumes consent nor asks for it on the host's behalf — it stores the
 * configuration it is given and reads the layer back.
 */

/** Which stored configuration a request addresses. */
export type HooksScopeWire = "user" | "project" | "project-local";

/** A shell command hook. */
export interface HooksCommandHookWire {
  type: "command";
  /** The command line, exactly as the engine would run it. */
  command: string;
  /** Kill the hook after this many milliseconds; omitted = the engine default. */
  timeout?: number;
  /** Suppress the hook's output in the TUI. */
  quiet?: boolean;
}

/** A prompt hook: the model decides, the engine does not run a shell. */
export interface HooksPromptHookWire {
  type: "prompt";
  /** Prompt text sent to the model; `$ARGUMENTS` is replaced with the event JSON. */
  prompt: string;
  /** Model override; omitted = the session model. */
  model?: string;
  timeout?: number;
  quiet?: boolean;
}

export type HooksHookWire = HooksCommandHookWire | HooksPromptHookWire;

/**
 * One matcher entry for a tool event.
 *
 * `matcher` is a tool-name pattern (`"Bash"`, `"Edit|Write"`, `"*"` or `""` for
 * every tool). Two entries in the same event may not share a matcher string: the
 * engine runs every matching entry, so a duplicate would silently run the same
 * hook twice. The handler refuses that instead of writing it.
 */
export interface HooksToolMatcherWire {
  matcher: string;
  hooks: HooksHookWire[];
}

/** One matcher entry for a simple (non-tool) event; it has no matcher pattern. */
export interface HooksSimpleMatcherWire {
  hooks: HooksHookWire[];
}

/**
 * One stored layer, mirroring the engine's `HooksConfig`.
 *
 * `disabled` disables every hook of this layer (a user-layer `false` still
 * overrides nothing by itself: any `true` anywhere disables). Every event key is
 * optional and an empty array is a stored "none". A prompt hook is only accepted
 * on the events the engine can evaluate one for.
 */
export interface HooksConfigWire {
  disabled?: boolean;
  PreToolUse?: HooksToolMatcherWire[];
  PostToolUse?: HooksToolMatcherWire[];
  PostToolUseFailure?: HooksToolMatcherWire[];
  PermissionRequest?: HooksToolMatcherWire[];
  UserPromptSubmit?: HooksSimpleMatcherWire[];
  Notification?: HooksSimpleMatcherWire[];
  Stop?: HooksSimpleMatcherWire[];
  SubagentStop?: HooksSimpleMatcherWire[];
  PreCompact?: HooksSimpleMatcherWire[];
  SessionStart?: HooksSimpleMatcherWire[];
  SessionEnd?: HooksSimpleMatcherWire[];
}

/**
 * Read one stored layer.
 *
 * `scope` is the only selector. An out-of-range scope is refused by the handler
 * with `success:false` (the frame is this family's either way), never widened to
 * another layer.
 */
export interface HooksConfigGetCommand {
  type: "hooks_config_get";
  request_id: string;
  scope: HooksScopeWire;
}

/**
 * The stored layer, or a refusal.
 *
 * `hooks` is always present: a layer with nothing configured is
 * `success: true, hooks: {}`. A refusal carries the layer that is still stored
 * (unchanged) plus `error`.
 */
export interface HooksConfigGetResponseMessage {
  type: "hooks_config_get_response";
  request_id: string;
  success: boolean;
  /**
   * The scope this reply is about. It echoes the requested value, so a refusal
   * of an unknown scope can name what was asked for instead of guessing one of
   * the three layers.
   */
  scope: string;
  hooks: HooksConfigWire;
  error?: string;
}

/**
 * Replace one stored layer.
 *
 * Whole-layer replace, like the TUI's own saves: the layer is one object in its
 * settings file, so a partial update would need per-entry identity these entries
 * do not have. The command writes the layer, persists it, and answers the layer
 * as stored — a client renders the read-back, never its own request echo.
 */
export interface HooksConfigSetCommand {
  type: "hooks_config_set";
  request_id: string;
  scope: HooksScopeWire;
  hooks: HooksConfigWire;
}

/**
 * The layer as stored after the write.
 *
 * On a refused write nothing is persisted, and `hooks` is the layer the engine
 * still holds. A write that reaches the settings manager but not the file is
 * reported as a failure with the file's content, because the file is what the
 * next process will read; the engine's in-memory copy of that layer may hold the
 * attempted value until it is reloaded, so a client renders this reply rather
 * than its own cache.
 *
 * The command never executes a hook and never previews one: the reply is
 * configuration only, and consent to run hooks belongs to the host UI.
 */
export interface HooksConfigSetResponseMessage {
  type: "hooks_config_set_response";
  request_id: string;
  success: boolean;
  /** The requested scope, echoed; see the get response. */
  scope: string;
  hooks: HooksConfigWire;
  error?: string;
}
