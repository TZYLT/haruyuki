import {
  splitShellSegments,
  splitShellSegmentsAllowCommandSubstitution,
  tokenizeShellWords,
} from "@/permissions/shell-analysis";

/**
 * Guard against the pgrep/pkill self-match trap.
 *
 * `pgrep -f <pattern>` and `pkill -f <pattern>` match against *full command
 * lines*. The shell that runs the command is itself a process whose command
 * line contains the pattern, so the query always matches at least one process:
 * `pgrep -f vite` reports the very shell that issued it, and `pkill -f vite`
 * kills that shell (or the whole pipeline) instead of the intended process.
 *
 * This module detects that shape statically so both shell tools can refuse it
 * with a rewrite suggestion. It is a workflow guard, not a security boundary.
 *
 * Documented non-goals:
 * - a pattern that interpolates a shell variable (`pgrep -f "$SERVICE"`) cannot
 *   be resolved without running the shell, so it is let through;
 * - `bash -c '...'` wrappers are not descended into;
 * - the pattern is matched with pgrep's own ERE semantics, so a pattern with
 *   metacharacters that also matches unrelated processes is still refused;
 * - a literal pattern is always written into the command line being matched,
 *   so it always self-matches. That is the trap, not a false positive: the
 *   rewrite is the same either way.
 */

/** Tools whose `-f` mode queries full command lines. */
type ProcessQueryTool = "pgrep" | "pkill";

export interface SelfMatchingProcessQuery {
  tool: ProcessQueryTool;
  /** The literal pattern that matches the command's own command line. */
  pattern: string;
}

/**
 * Reserved words that can precede the command word in a segment produced by
 * the shell splitter, which splits on `;`, `|`, `&&`, `||` and newlines but
 * leaves loop/conditional keywords attached to their statement. Mirrors
 * `foreground-sleep.ts` rather than importing its private constant.
 */
const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "while",
  "until",
  "do",
  "done",
  "for",
  "case",
  "esac",
  "select",
  "coproc",
  "function",
  "{",
  "}",
  "(",
  ")",
  "!",
  "time",
]);

/** `FOO=bar` prefixes that precede the command word. */
const ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** pgrep/pkill short options that consume a value from the next token. */
const VALUE_SHORT_OPTIONS = new Set([
  "d", // --delimiter
  "P", // --parent
  "g", // --pgroup
  "G", // --group
  "s", // --session
  "t", // --terminal
  "u", // --euid
  "U", // --uid
  "F", // --pidfile
]);

/** pgrep/pkill long options that consume a value from the next token. */
const VALUE_LONG_OPTIONS = new Set([
  "delimiter",
  "parent",
  "pgroup",
  "group",
  "session",
  "terminal",
  "euid",
  "uid",
  "pidfile",
  "older",
  "runstates",
  "signal",
  "ns",
  "nslist",
]);

/**
 * A bare signal argument: `-9`, `-TERM`, `-USR1`. Never a pattern. A named
 * signal is at least two characters (`-HUP`, `-KILL`); a single uppercase
 * letter is a value-taking short option (`-P`, `-U`, `-F`, `-G`), so it must
 * fall through to the cluster branch below instead of being read as a signal.
 */
const SIGNAL_TOKEN = /^-(?:[0-9]+|[A-Z][A-Z0-9+]+)$/;

/** Switch that makes the pattern match full command lines. */
const FULL_MATCH_SHORT_OPTION = "f";
const FULL_MATCH_LONG_OPTION = "full";

/**
 * An unexpanded variable reference. A pattern like this cannot be resolved
 * statically, so the command is let through (documented non-goal).
 */
const VARIABLE_PATTERN = /\$\{?[A-Za-z_0-9]/;

interface ParsedInvocation {
  /** Whether `-f`/`--full` was present, i.e. the query matches command lines. */
  fullMatch: boolean;
  /** First non-option operand: the pattern pgrep/pkill matches on. */
  pattern: string | null;
}

/**
 * Walk the arguments of a pgrep/pkill invocation. Options are skipped together
 * with their values, and the first non-option operand is the pattern. `--` ends
 * option parsing; an invocation that ends on a value-taking option has none.
 */
function parseInvocation(tokens: string[]): ParsedInvocation {
  let fullMatch = false;
  let pattern: string | null = null;
  let index = 0;

  while (index < tokens.length) {
    const token = tokens[index] ?? "";

    if (token === "--") {
      pattern = tokens[index + 1] ?? null;
      break;
    }

    if (SIGNAL_TOKEN.test(token)) {
      index += 1;
      continue;
    }

    if (token.startsWith("--")) {
      const separator = token.indexOf("=");
      const name = (
        separator === -1 ? token.slice(2) : token.slice(2, separator)
      ).toLowerCase();
      if (name === FULL_MATCH_LONG_OPTION) {
        fullMatch = true;
      }
      // A long option without an inline `=value` consumes the next token.
      if (separator === -1 && VALUE_LONG_OPTIONS.has(name)) {
        index += 1;
      }
      index += 1;
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      // A short token is a cluster (`-af`) or an option taking its value inline
      // (`-d,`); either way the cluster may hide the `-f` switch.
      const cluster = token.slice(1);
      for (let position = 0; position < cluster.length; position += 1) {
        const letter = cluster[position] ?? "";
        if (letter === FULL_MATCH_SHORT_OPTION) {
          fullMatch = true;
        }
        if (VALUE_SHORT_OPTIONS.has(letter)) {
          // The value is the rest of the cluster, or the next token.
          if (position === cluster.length - 1) {
            index += 1;
          }
          break;
        }
      }
      index += 1;
      continue;
    }

    pattern = token;
    break;
  }

  return { fullMatch, pattern };
}

/**
 * The words of a segment starting at its command word, with shell keywords and
 * assignment prefixes skipped. Null when the segment has no command word.
 */
function commandWords(segment: string): string[] | null {
  const tokens = tokenizeShellWords(segment);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (!SHELL_KEYWORDS.has(token) && !ASSIGNMENT_PREFIX.test(token)) {
      break;
    }
    index += 1;
  }
  if (index >= tokens.length) {
    return null;
  }
  return tokens.slice(index);
}

function patternMatchesCommand(pattern: string, command: string): boolean {
  try {
    return new RegExp(pattern).test(command);
  } catch {
    // An invalid ERE makes pgrep fail on its own; do not guess.
    return false;
  }
}

/**
 * Return the offending `{tool, pattern}` when `command` would match its own
 * process, or null when it is safe, unparseable, or the platform is not Linux.
 *
 * Non-Linux returns null on purpose: pgrep/pkill are POSIX tools and the
 * Windows/MSYS shell in this project does not ship them (D28), so the guard
 * would only add noise there.
 */
export function findSelfMatchingProcessQuery(
  command: string,
  platform: NodeJS.Platform = process.platform,
): SelfMatchingProcessQuery | null {
  if (platform !== "linux") {
    return null;
  }
  if (!command.includes("pgrep") && !command.includes("pkill")) {
    return null;
  }

  const segments =
    splitShellSegmentsAllowCommandSubstitution(command) ??
    splitShellSegments(command);
  if (!segments) {
    return null;
  }

  for (const segment of segments) {
    const words = commandWords(segment);
    if (!words) {
      continue;
    }
    const [rawCommandWord, ...rest] = words;
    const executable = (rawCommandWord ?? "").split("/").pop() ?? "";
    if (executable !== "pgrep" && executable !== "pkill") {
      continue;
    }

    const { fullMatch, pattern } = parseInvocation(rest);
    if (!fullMatch || !pattern || VARIABLE_PATTERN.test(pattern)) {
      continue;
    }
    if (patternMatchesCommand(pattern, command)) {
      return { tool: executable, pattern };
    }
  }

  return null;
}

/**
 * Bracket the first character so the pattern stops matching its own command
 * line: `vite` becomes `[v]ite`. Only safe for a leading word character;
 * otherwise the caller gets the generic `[t]est` example instead.
 */
function bracketFirstCharacter(pattern: string): string | null {
  const first = pattern[0];
  if (!first || !/[A-Za-z0-9_]/.test(first)) {
    return null;
  }
  return `[${first}]${pattern.slice(1)}`;
}

/** Model-facing refusal with the rewrites that avoid the trap. */
export function selfMatchingProcessQueryMessage(
  query: SelfMatchingProcessQuery,
): string {
  const { tool, pattern } = query;
  const suggestedPattern = bracketFirstCharacter(pattern) ?? "[t]est";
  return [
    "Blocked: pgrep/pkill with -f matches the shell that runs it, so it",
    "reports (or kills) this command instead of the intended process.",
    "",
    `  ${tool} -f ${pattern} matches its own command line.`,
    "",
    "Rewrite it in one of two ways:",
    "1. Capture the PID when you start the process, then wait on that PID:",
    '   run "npm run dev & echo $!" and then "wait <pid>" (or "kill <pid>").',
    "2. Bracket one character so the pattern stops matching itself:",
    `   ${tool} -f ${suggestedPattern}`,
  ].join("\n");
}
