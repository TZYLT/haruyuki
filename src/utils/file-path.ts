import * as os from "node:os";
import * as path from "node:path";

/** Injection points for `expandFilePath`; both default to this process. */
export interface ExpandFilePathOptions {
  /** Environment consulted for `$VAR` / `${VAR}` (default: `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Home directory used for `~` (default: `os.homedir()`). */
  homeDir?: string;
}

/** A home reference is a tilde that is a whole path segment, not `~user`-style. */
const LEADING_HOME = /^~($|[\\/])/;

/**
 * Expand a file_path argument before resolving it:
 * 1. Expand a leading `~` (`~`, `~/x`, `~\x`) to the home directory.
 * 2. Expand `$VAR` and `${VAR}` references using `env` (fallback: leave
 *    the token as-is so the downstream error message is still readable).
 * 3. Resolve relative paths against `userCwd`.
 *
 * `env` and `homeDir` are injectable so a caller with its own environment (and
 * every test) never depends on the ambient process state; omitting them keeps
 * the previous behaviour exactly.
 */
export function expandFilePath(
  filePath: string,
  userCwd: string,
  options: ExpandFilePathOptions = {},
): string {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();

  // 1. Tilde expansion
  let expanded = filePath;
  if (LEADING_HOME.test(expanded)) {
    expanded =
      expanded === "~" ? homeDir : path.join(homeDir, expanded.slice(2));
  }

  // 2. Environment-variable expansion ($VAR and ${VAR})
  expanded = expanded.replace(
    /\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced?: string, unbraced?: string) => {
      const name = braced ?? unbraced ?? "";
      return env[name] ?? match; // leave unresolved vars intact
    },
  );

  // 3. Absolute vs relative
  return path.isAbsolute(expanded) ? expanded : path.resolve(userCwd, expanded);
}
