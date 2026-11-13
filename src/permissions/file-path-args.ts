// src/permissions/file-path-args.ts
// One expansion pass over the tool arguments that name a filesystem target.
//
// A-02 (narrow scheme D20): `Read`/`Write`/`Edit` expand `~` and `$VAR` in their
// own implementations, but the check ran first and saw the raw token, so a call
// opening `<home>/notes` was judged as if it opened `<cwd>/~/notes`.
//
// Narrow by design: a value is rewritten only when it is a home reference
// (`~`, `~/x`, `~\x`) or contains `$VAR`. Ordinary relative and absolute paths
// keep their spelling, so `matcher.ts`'s Windows absolute-path branches never
// see a different value and a rule that matched still matches.

import { type ExpandFilePathOptions, expandFilePath } from "@/utils/file-path";
import { canonicalToolName } from "./canonical";

type ToolArgs = Record<string, unknown>;

const FILE_PATH_KEYS = ["file_path", "path", "notebook_path"] as const;

/** Tools whose `pattern` is a path prefix, not a regular expression. */
const PATTERN_IS_PATH_TOOLS = new Set(["Glob", "Grep"]);

/** Tools whose decision is read from a path argument. */
const PATH_ARG_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "ListDir",
  "ViewImage",
  "ReadLSP",
]);

/** `~`, `~/x`, `~\x` — a leading tilde is a home directory, not a file name. */
const LEADING_HOME = /^~($|[\\/])/;

/** `$NAME` or `${NAME}` anywhere in a value known to be a path. */
const VARIABLE_REFERENCE = /\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*)/;

/** A leading variable component (`$HOME/x`, bare `$HOME`). */
const LEADING_VARIABLE = /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*)(?:$|[\\/])/;

/**
 * Expand the path arguments of one tool call. Returns the *same object* when
 * nothing changed, so an ordinary path allocates nothing.
 */
export function expandPathArgs(
  toolName: string,
  toolArgs: ToolArgs,
  workingDirectory: string,
  options: ExpandFilePathOptions = {},
): ToolArgs {
  const canonical = canonicalToolName(toolName);
  if (!PATH_ARG_TOOLS.has(canonical)) return toolArgs;

  const keys: readonly string[] = PATTERN_IS_PATH_TOOLS.has(canonical)
    ? [...FILE_PATH_KEYS, "pattern"]
    : FILE_PATH_KEYS;

  let expanded: ToolArgs | null = null;
  for (const key of keys) {
    const value = toolArgs[key];
    if (typeof value !== "string" || value.length === 0) continue;
    // A `pattern` must be path-shaped from its first character: Grep's pattern
    // is a regular expression, where a mid-value `$NAME` is an anchor plus text.
    const expandable =
      key === "pattern"
        ? LEADING_HOME.test(value) || LEADING_VARIABLE.test(value)
        : LEADING_HOME.test(value) || VARIABLE_REFERENCE.test(value);
    if (!expandable) continue;

    expanded = {
      ...(expanded ?? toolArgs),
      [key]: expandFilePath(value, workingDirectory, options),
    };
  }

  return expanded ?? toolArgs;
}

/** Credential-shaped environment names; anything else is readable in a trace. */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|AUTH/i;

/** Shorter values are not worth mangling a readable trace for. */
const MIN_SECRET_LENGTH = 6;

const REDACTED = "<redacted>";

/**
 * Mask credential-looking environment values in text bound for stderr:
 * `expandPathArgs` substitutes values into the recorded path, so
 * `Read("$GITHUB_TOKEN")` would otherwise print the token in the trace.
 */
export function redactPathSecrets(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let redacted = text;
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < MIN_SECRET_LENGTH) continue;
    if (!SECRET_NAME.test(name)) continue;
    redacted = redacted.split(value).join(REDACTED);
  }
  return redacted;
}
