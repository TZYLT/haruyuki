import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import type { HooksConfig } from "@/hooks/types";
import { loadHooksFromLocation } from "@/hooks/writer";
import { settingsManager } from "@/settings-manager";
import {
  APP_SUBDIRS,
  appHomePath,
  projectAppHomePath,
} from "@/utils/app-paths";

/**
 * Where a hooks layer lives and whether this process may write it.
 *
 * The wire never carries a path: a client names one of three scopes and this
 * module resolves it. `user` is the harness home's settings file; `project` and
 * `project-local` are the *listener process's own working directory*, which is
 * the only project identity the engine can trust — a client-supplied path would
 * let a request write hook commands into a directory it does not own.
 *
 * The probe exists because the settings manager persists project layers
 * asynchronously and swallows that failure (`updateProjectSettings` catches and
 * logs). A save that cannot reach disk therefore looks successful through the
 * manager alone, so the writer is checked up front and the stored file is read
 * back afterwards.
 */

export type HooksScope = "user" | "project" | "project-local";

export const HOOKS_SCOPES: readonly HooksScope[] = [
  "user",
  "project",
  "project-local",
];

/** Why a layer could not be addressed or written, in a client-actionable class. */
export type HooksLayerFailureClass = "permission" | "read-only" | "path";

export const HOOKS_SCOPE_MESSAGES = {
  invalidScope:
    "invalid_hooks_scope: scope must be user, project or project-local",
  noWorkingDirectory:
    "hooks_config_unavailable: the listener has no trusted working directory for the project layers",
  collidingWorkingDirectory:
    "hooks_config_unavailable: the listener's working directory is the harness home, so there is no project layer to write",
  notLoaded: "hooks_config_unavailable: the settings store is not initialized",
} as const;

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Map a filesystem error onto the class a client can act on.
 *
 * Windows reports the read-only attribute as `EPERM`, `EACCES` is an ACL
 * denial and `EROFS` a read-only mount; the three stay distinct because "ask an
 * administrator" and "clear the read-only flag" are different instructions.
 */
export function classifyLayerError(
  error: unknown,
): HooksLayerFailureClass | "unknown" {
  switch (errorCode(error)) {
    case "EACCES":
      return "permission";
    case "EPERM":
    case "EROFS":
      return "read-only";
    case "EISDIR":
    case "ENOTDIR":
    case "ENOENT":
      return "path";
    default:
      return "unknown";
  }
}

/** Parse a requested scope; anything outside the three layers is refused. */
export function parseHooksScope(value: unknown): HooksScope | null {
  return typeof value === "string" &&
    (HOOKS_SCOPES as readonly string[]).includes(value)
    ? (value as HooksScope)
    : null;
}

export type ListenerDirectory = { cwd: string } | { error: string };

/**
 * The listener's own working directory, checked to be a usable directory.
 *
 * This is the trusted fact the project layers are resolved against. A process
 * whose working directory was removed (or is not absolute) has no project
 * identity, and a write is refused rather than guessed at.
 */
export function resolveListenerWorkingDirectory(): ListenerDirectory {
  let cwd: string;
  try {
    cwd = process.cwd();
  } catch (error) {
    return {
      error: `${HOOKS_SCOPE_MESSAGES.noWorkingDirectory} (${
        error instanceof Error ? error.message : String(error)
      })`,
    };
  }
  if (cwd.length === 0) {
    return { error: HOOKS_SCOPE_MESSAGES.noWorkingDirectory };
  }
  try {
    if (!statSync(cwd).isDirectory()) {
      return {
        error: `${HOOKS_SCOPE_MESSAGES.noWorkingDirectory} (not a directory)`,
      };
    }
  } catch (error) {
    return {
      error: `${HOOKS_SCOPE_MESSAGES.noWorkingDirectory} (${
        errorCode(error) ?? "unresolvable"
      })`,
    };
  }
  return { cwd };
}

export type HooksLayer = { path: string; label: string } | { error: string };

function isProjectPathCollidingWithGlobal(cwd: string): boolean {
  const globalPath = appHomePath([APP_SUBDIRS.settingsFile]);
  const projectPath = projectAppHomePath(cwd, APP_SUBDIRS.settingsFile);
  return projectPath === globalPath;
}

/**
 * The file one scope addresses, or why this process cannot address it.
 *
 * `project` is refused when the working directory *is* the harness home: the
 * project and user files would be the same file, and silently writing the user
 * layer for a project request would misreport where the hooks went.
 */
export function resolveHooksLayer(scope: HooksScope, cwd: string): HooksLayer {
  switch (scope) {
    case "user":
      return {
        path: appHomePath([APP_SUBDIRS.settingsFile]),
        label: "user",
      };
    case "project":
      if (isProjectPathCollidingWithGlobal(cwd)) {
        return { error: HOOKS_SCOPE_MESSAGES.collidingWorkingDirectory };
      }
      return {
        path: projectAppHomePath(cwd, APP_SUBDIRS.settingsFile),
        label: "project",
      };
    case "project-local":
      return {
        path: projectAppHomePath(cwd, APP_SUBDIRS.localSettingsFile),
        label: "project-local",
      };
  }
}

function unwritable(
  label: string,
  failure: HooksLayerFailureClass | "unknown",
  detail: string,
): Error {
  const error = new Error(
    `hooks_config_unwritable: the ${label} layer is not writable (${failure}): ${detail}`,
  );
  return error;
}

/**
 * Refuse before the writer touches anything if the layer file cannot take a write.
 *
 * The nearest existing ancestor of the target file must be a writable
 * directory, and an existing target must be a writable regular file. This is a
 * pre-flight check, not a guarantee against a race: the handler reads the file
 * back after the save for that.
 */
export function probeHooksLayerFile(layer: {
  path: string;
  label: string;
}): void {
  let existingDir = dirname(layer.path);
  while (!existsSync(existingDir)) {
    const parent = dirname(existingDir);
    if (parent === existingDir) break;
    existingDir = parent;
  }
  try {
    if (!statSync(existingDir).isDirectory()) {
      throw unwritable(
        layer.label,
        "path",
        `${existingDir} is not a directory`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("hooks_config_")) {
      throw error;
    }
    throw unwritable(layer.label, classifyLayerError(error), String(error));
  }

  if (existsSync(layer.path)) {
    const stats = statSync(layer.path);
    if (stats.isDirectory()) {
      throw unwritable(
        layer.label,
        "path",
        `${layer.path} is a directory, not a settings file`,
      );
    }
    try {
      accessSync(layer.path, constants.W_OK);
    } catch (error) {
      throw unwritable(
        layer.label,
        classifyLayerError(error),
        error instanceof Error ? error.message : String(error),
      );
    }
    return;
  }

  try {
    accessSync(existingDir, constants.W_OK);
  } catch (error) {
    throw unwritable(
      layer.label,
      classifyLayerError(error),
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** The hooks section of one layer file, read from disk; `null` when there is none. */
export function readStoredHooks(path: string): HooksConfig | null {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object") return null;
  const hooks = (parsed as { hooks?: unknown }).hooks;
  return hooks && typeof hooks === "object" ? (hooks as HooksConfig) : null;
}

/**
 * Read one layer through the engine's own loader.
 *
 * The project layers are only visible to the settings manager once they have
 * been loaded into its cache, so an unwarmed layer would read as empty; load it
 * first, then ask the loader for the value so the wire and the TUI see one
 * reading.
 */
export async function readHooksLayer(
  scope: HooksScope,
  cwd: string,
): Promise<HooksConfig> {
  if (scope === "project") {
    try {
      settingsManager.getProjectSettings(cwd);
    } catch {
      await settingsManager.loadProjectSettings(cwd);
    }
  } else if (scope === "project-local") {
    try {
      settingsManager.getLocalProjectSettings(cwd);
    } catch {
      await settingsManager.loadLocalProjectSettings(cwd);
    }
  }
  return loadHooksFromLocation(scope, cwd);
}
