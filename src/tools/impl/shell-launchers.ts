import { lstatSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

const SEP = "\u0000";
type ShellLaunchOptions = {
  login?: boolean;
  env?: NodeJS.ProcessEnv;
  powershellEnvAliases?: string[];
  preservePowerShellExitCode?: boolean;
};

export const STRICT_SHELL_ENV_VAR = "HARUYUKI_BASH_STRICT";
export const STRICT_SHELL_PRELUDE = "set -euo pipefail";
export const POWERSHELL_UTF8_OUTPUT_PREFIX =
  "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";
// `$LASTEXITCODE` remains stale after PowerShell statements. Only propagate it
// when the parsed final operation is a command that resolves to an application.
// Language expressions and PowerShell scripts use PowerShell's ERROR semantics.
export const POWERSHELL_EXIT_CODE_SUFFIX =
  "\n$__haruyukiCommandSucceeded = $?; " +
  "if ($__haruyukiCommandSucceeded) { exit 0 }; " +
  "$__haruyukiFinalCommand = $null; " +
  "if ($null -ne $__haruyukiFinalCommandName) { try { $__haruyukiFinalCommand = $ExecutionContext.InvokeCommand.GetCommand($__haruyukiFinalCommandName, [System.Management.Automation.CommandTypes]::All) } catch {} }; " +
  "while ($__haruyukiFinalCommand -is [System.Management.Automation.AliasInfo]) { $__haruyukiFinalCommand = $__haruyukiFinalCommand.ResolvedCommand }; " +
  "if (($__haruyukiFinalCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application) -and ($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -ne 0)) { exit $LASTEXITCODE }; " +
  "exit 1";

const POWERSHELL_ENV_ALIASES = [
  "MEMORY_DIR",
  "LETTA_MEMORY_DIR",
  "AGENT_ID",
  "HARUYUKI_AGENT_ID",
  "HARUYUKI_PARENT_AGENT_ID",
  "CONVERSATION_ID",
  "HARUYUKI_CONVERSATION_ID",
  "USER_CWD",
];

const WINDOWS_PWSH_FALLBACK_PATH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const WINDOWS_POWERSHELL_FALLBACK_PATH =
  "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

function isValidEnvAlias(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function isTruthyEnvValue(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

export function withStrictShellPrelude(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (process.platform === "win32") return command;
  if (!isTruthyEnvValue(env[STRICT_SHELL_ENV_VAR])) return command;
  return `${STRICT_SHELL_PRELUDE}\n${command}`;
}

function pushUnique(
  list: string[][],
  seen: Set<string>,
  entry: string[],
): void {
  if (!entry.length || !entry[0]) return;
  const key = entry.join(SEP);
  if (seen.has(key)) return;
  seen.add(key);
  list.push(entry);
}

function normalizePowerShellCommand(command: string): string {
  const trimmed = command.trim();
  if (
    trimmed.startsWith("&") ||
    trimmed.startsWith('"') ||
    trimmed.startsWith("'")
  ) {
    return trimmed.startsWith("&") ? trimmed : `& ${trimmed}`;
  }
  return trimmed;
}

function prefixPowerShellCommandWithUtf8Output(command: string): string {
  const trimmed = command.trimStart();
  if (trimmed.startsWith(POWERSHELL_UTF8_OUTPUT_PREFIX)) {
    return command;
  }
  return `${POWERSHELL_UTF8_OUTPUT_PREFIX}${command}`;
}

function stripPowerShellUtf8OutputPrefix(command: string): string {
  const trimmed = command.trimStart();
  if (!trimmed.startsWith(POWERSHELL_UTF8_OUTPUT_PREFIX)) {
    return command;
  }

  const leadingWhitespace = command.slice(0, command.length - trimmed.length);
  return `${leadingWhitespace}${trimmed.slice(POWERSHELL_UTF8_OUTPUT_PREFIX.length)}`;
}

export function buildPowerShellCommand(
  command: string,
  envAliases: string[] = [],
  preserveExitCode = false,
): string {
  const powerShellCommand = stripPowerShellUtf8OutputPrefix(
    normalizePowerShellCommand(command),
  );
  const aliases = [
    ...new Set([...POWERSHELL_ENV_ALIASES, ...envAliases]),
  ].filter(isValidEnvAlias);
  const aliasPrelude = aliases
    .map((name) => `$${name} = $env:${name}`)
    .join("; ");
  const encodedCommand = Buffer.from(powerShellCommand, "utf16le").toString(
    "base64",
  );
  const exitCodePrefix = preserveExitCode
    ? "$global:LASTEXITCODE = $null; " +
      `$__haruyukiHookText = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String('${encodedCommand}')); ` +
      "$__haruyukiTokens = $null; $__haruyukiParseErrors = $null; " +
      "$__haruyukiHookAst = [System.Management.Automation.Language.Parser]::ParseInput($__haruyukiHookText, [ref]$__haruyukiTokens, [ref]$__haruyukiParseErrors); " +
      "$__haruyukiStatements = $__haruyukiHookAst.EndBlock.Statements; " +
      "$__haruyukiFinalStatement = if ($__haruyukiStatements.Count -gt 0) { $__haruyukiStatements[$__haruyukiStatements.Count - 1] } else { $null }; " +
      "$__haruyukiFinalPipelineElement = if ($__haruyukiFinalStatement -is [System.Management.Automation.Language.PipelineAst]) { $__haruyukiFinalStatement.PipelineElements[$__haruyukiFinalStatement.PipelineElements.Count - 1] } else { $null }; " +
      "$__haruyukiFinalCommandName = if ($__haruyukiFinalPipelineElement -is [System.Management.Automation.Language.CommandAst]) { $__haruyukiFinalPipelineElement.GetCommandName() } else { $null }; "
    : "";
  const exitCodeSuffix = preserveExitCode ? POWERSHELL_EXIT_CODE_SUFFIX : "";
  return prefixPowerShellCommandWithUtf8Output(
    `${aliasPrelude}; ${exitCodePrefix}${powerShellCommand}${exitCodeSuffix}`,
  );
}

function windowsLaunchers(
  command: string,
  envAliases: string[] = [],
  preserveExitCode = false,
): string[][] {
  const trimmed = command.trim();
  if (!trimmed) return [];
  const launchers: string[][] = [];
  const seen = new Set<string>();
  const powerShellCommand = buildPowerShellCommand(
    trimmed,
    envAliases,
    preserveExitCode,
  );

  // Match Codex's PowerShell order: prefer PowerShell Core (`pwsh`) when
  // available, then fall back to Windows PowerShell.
  pushUnique(launchers, seen, [
    "pwsh",
    "-NoProfile",
    "-Command",
    powerShellCommand,
  ]);
  pushUnique(launchers, seen, [
    WINDOWS_PWSH_FALLBACK_PATH,
    "-NoProfile",
    "-Command",
    powerShellCommand,
  ]);
  pushUnique(launchers, seen, [
    "powershell",
    "-NoProfile",
    "-Command",
    powerShellCommand,
  ]);
  pushUnique(launchers, seen, [
    WINDOWS_POWERSHELL_FALLBACK_PATH,
    "-NoProfile",
    "-Command",
    powerShellCommand,
  ]);

  // Fall back to cmd.exe if PowerShell fails.
  pushUnique(launchers, seen, ["cmd.exe", "/d", "/s", "/c", trimmed]);

  return launchers;
}

function shellCommandFlag(shellName: string, login: boolean): string {
  if (!login) return "-c";
  const normalized = shellName.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("bash") || normalized.includes("zsh")) {
    return "-lc";
  }
  return "-c";
}

function pathEnvValue(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

function pathExtValue(env: NodeJS.ProcessEnv): string {
  return env.PATHEXT ?? env.PathExt ?? ".COM;.EXE;.BAT;.CMD";
}

function hasPathSeparator(executable: string): boolean {
  return executable.includes("/") || executable.includes("\\");
}

function hasFileExtension(executable: string): boolean {
  const basename = executable.split(/[\\/]/).pop() ?? executable;
  return /\.[^.]+$/.test(basename);
}

function shellCandidateExists(candidate: string): boolean {
  try {
    // MSIX app execution aliases are reparse points: stat/exists can report
    // false even though Windows can launch them. Inspect the entry itself.
    lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutablePath(
  executable: string,
  env: NodeJS.ProcessEnv,
): string | null {
  if (isAbsolute(executable) || hasPathSeparator(executable)) {
    return shellCandidateExists(executable) ? executable : null;
  }

  const pathDelimiter = process.platform === "win32" ? ";" : delimiter;
  const pathEntries = pathEnvValue(env).split(pathDelimiter).filter(Boolean);
  const executableNames = [executable];
  if (process.platform === "win32" && !hasFileExtension(executable)) {
    for (const extension of pathExtValue(env).split(";").filter(Boolean)) {
      executableNames.push(`${executable}${extension}`);
    }
  }

  for (const entry of pathEntries) {
    for (const name of executableNames) {
      const candidate = join(entry, name);
      if (shellCandidateExists(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export function selectAvailableShellLauncher(
  launchers: string[][],
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  if (process.platform !== "win32") {
    return launchers[0];
  }

  for (const launcher of launchers) {
    const executable = launcher[0];
    if (!executable) continue;

    const resolvedExecutable = resolveExecutablePath(executable, env);
    if (resolvedExecutable) {
      return [resolvedExecutable, ...launcher.slice(1)];
    }
  }

  return launchers.at(-1);
}

function unixLaunchers(command: string, login: boolean): string[][] {
  const trimmed = command.trim();
  if (!trimmed) return [];
  const launchers: string[][] = [];
  const seen = new Set<string>();

  // On macOS, ALWAYS prefer zsh first due to bash 3.2's HEREDOC parsing bug
  // with odd numbers of apostrophes. This takes precedence over $SHELL.
  if (process.platform === "darwin") {
    pushUnique(launchers, seen, [
      "/bin/zsh",
      shellCommandFlag("/bin/zsh", login),
      trimmed,
    ]);
  }

  // Try user's preferred shell from $SHELL environment variable
  // Use login semantics only when explicitly requested.
  const envShell = process.env.SHELL?.trim();
  if (envShell) {
    pushUnique(launchers, seen, [
      envShell,
      shellCommandFlag(envShell, login),
      trimmed,
    ]);
  }

  // Fallback defaults - prefer simple "bash" PATH lookup first (like original code),
  // then absolute paths.
  const defaults: string[][] =
    process.platform === "darwin"
      ? [
          ["/bin/zsh", shellCommandFlag("/bin/zsh", login), trimmed],
          ["bash", shellCommandFlag("bash", login), trimmed], // PATH lookup, like original
          ["/bin/bash", shellCommandFlag("/bin/bash", login), trimmed],
          ["/usr/bin/bash", shellCommandFlag("/usr/bin/bash", login), trimmed],
          ["/bin/sh", shellCommandFlag("/bin/sh", login), trimmed],
          ["/bin/ash", shellCommandFlag("/bin/ash", login), trimmed],
          ["/usr/bin/env", "zsh", shellCommandFlag("zsh", login), trimmed],
          ["/usr/bin/env", "bash", shellCommandFlag("bash", login), trimmed],
          ["/usr/bin/env", "sh", shellCommandFlag("sh", login), trimmed],
          ["/usr/bin/env", "ash", shellCommandFlag("ash", login), trimmed],
        ]
      : [
          ["/bin/bash", shellCommandFlag("/bin/bash", login), trimmed],
          ["/usr/bin/bash", shellCommandFlag("/usr/bin/bash", login), trimmed],
          ["/bin/zsh", shellCommandFlag("/bin/zsh", login), trimmed],
          ["/bin/sh", shellCommandFlag("/bin/sh", login), trimmed],
          ["/bin/ash", shellCommandFlag("/bin/ash", login), trimmed],
          ["/usr/bin/env", "bash", shellCommandFlag("bash", login), trimmed],
          ["/usr/bin/env", "zsh", shellCommandFlag("zsh", login), trimmed],
          ["/usr/bin/env", "sh", shellCommandFlag("sh", login), trimmed],
          ["/usr/bin/env", "ash", shellCommandFlag("ash", login), trimmed],
        ];
  for (const entry of defaults) {
    pushUnique(launchers, seen, entry);
  }
  return launchers;
}

export function buildShellLaunchers(
  command: string,
  options?: ShellLaunchOptions,
): string[][] {
  const login = options?.login ?? false;
  const commandToRun = withStrictShellPrelude(command, options?.env);
  return process.platform === "win32"
    ? windowsLaunchers(
        commandToRun,
        options?.powershellEnvAliases,
        options?.preservePowerShellExitCode,
      )
    : unixLaunchers(commandToRun, login);
}

/**
 * The Windows shells whose **pipeline** spawn must open its own hidden console.
 *
 * Both spellings are listed because the resolved launcher is an absolute path
 * (`C:\Windows\...\powershell.exe`) while a PATH launcher is the bare name.
 */
const WINDOWS_SHELL_EXECUTABLES = new Set([
  "pwsh",
  "pwsh.exe",
  "powershell",
  "powershell.exe",
  "cmd",
  "cmd.exe",
]);

/**
 * Whether a pipeline spawn of `executable` has to pass `windowsHide` (R-08.1).
 *
 * On Windows a piped child shares the parent's console, and starting Windows
 * PowerShell 5.1 in a console re-applies console properties and can drop the
 * window to the raster font (measured in `cli/helpers/console-font.ts`). Asking
 * for `windowsHide` gives the child a console nobody looks at, so starting the
 * shell does not touch the TUI's window. Only the pipeline path does this: the
 * interactive PTY path must keep sharing the console, and non-shell children
 * (`node`, `taskkill`) were never implicated.
 *
 * `platform` is injectable so the rule can be pinned by a test on any host.
 */
export function needsHiddenWindowsConsole(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return false;
  const basename = executable.split(/[\\/]/).pop() ?? "";
  return WINDOWS_SHELL_EXECUTABLES.has(basename.toLowerCase());
}
