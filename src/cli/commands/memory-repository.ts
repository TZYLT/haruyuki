/**
 * /memory remote command handler.
 *
 * Configures an additional git remote that the memfs repo pushes to after
 * every commit. Backed by per-repo git config (`letta.memoryRepository.url`)
 * and a post-commit hook installed by src/agent/memoryGit.ts.
 *
 * Usage:
 *   /memory remote set <url>    Configure a remote URL
 *   /memory remote unset        Remove the configured URL
 *   /memory remote status       Show current URL + tail of push log
 *   /memory remote push         Force a push now (useful after a failure)
 *   /memory remote help         Show usage
 *
 * The repository operations live in `agent/memory-repository-service` so the
 * app-server wire and this command answer from one implementation; this module
 * owns only the command spelling and the receipt copy.
 */

import { getCurrentAgentId } from "@/agent/context";
import {
  getMemoryRemoteStatus,
  normalizeMemoryRemoteUrl,
  pushMemoryRemote,
  setMemoryRemote,
  unsetMemoryRemote,
} from "@/agent/memory-repository-service";

export interface MemoryRepositoryCommandResult {
  output: string;
}

function resolveAgentId(): string | null {
  try {
    const scoped = getCurrentAgentId().trim();
    if (scoped) {
      return scoped;
    }
  } catch {
    // Fall through to env.
  }
  const fromEnv = (
    process.env.HARUYUKI_AGENT_ID ||
    process.env.AGENT_ID ||
    ""
  ).trim();
  return fromEnv || null;
}

const HELP_TEXT = `Memory repository commands:

  /memory-repository set <url>    Configure an additional git remote
  /memory-repository unset        Remove the configured URL
  /memory-repository status       Show current URL + recent push log
  /memory-repository push         Force a push to the configured URL now

Your agent's memory repo will push to this URL after every commit, in addition
to the haruyuki server. The URL is stored in the memfs repo's local git config
(letta.memoryRepository.url) so each agent has its own setting.

Auth uses your existing git credentials — SSH keys, credential helpers, or
tokens in the URL. Letta does not store tokens for this feature.

Examples:
  /memory-repository set git@github.com:you/my-memory.git
  /memory-repository set https://github.com/you/my-memory.git
  /memory-repository status
  /memory remote unset`;

export async function handleMemoryRepositoryCommand(
  args: string[],
): Promise<MemoryRepositoryCommandResult> {
  const agentId = resolveAgentId();
  if (!agentId) {
    return {
      output:
        "No agent is currently selected. Open an agent first, then run /memory remote again.",
    };
  }
  const [subcommand, ...rest] = args;

  switch ((subcommand ?? "").toLowerCase()) {
    case "set": {
      const rawUrl = rest.join(" ").trim();
      if (!normalizeMemoryRemoteUrl(rawUrl)) {
        return { output: "Usage: /memory remote set <url>" };
      }

      try {
        const result = await setMemoryRemote(agentId, rawUrl, {
          initialPush: true,
        });
        const initialPush = result.initialPush;
        if (initialPush === null) {
          return { output: `Memory-repository URL set to ${result.url}.` };
        }
        if (initialPush.timedOut) {
          return {
            output: `Memory-repository URL set to ${result.url}.\nInitial push still running — check /memory remote status for result.`,
          };
        }
        if (initialPush.ok) {
          return {
            output: `Memory-repository URL set to ${result.url}.\nInitial push succeeded.`,
          };
        }
        return {
          output: `Memory-repository URL set to ${result.url}.\nInitial push failed:\n${initialPush.output}\n\nFix the issue and run /memory remote push to retry, or just wait for the next commit.`,
        };
      } catch (err) {
        return {
          output: `Failed to set memory-repository URL: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    case "unset":
    case "remove":
    case "delete":
    case "rm": {
      const result = await unsetMemoryRemote(agentId);
      if (!result.removed) {
        return { output: "No memory-repository URL was configured." };
      }
      return {
        output: `Memory-repository URL removed (was ${result.previousUrl}).`,
      };
    }

    case "status": {
      const status = await getMemoryRemoteStatus(agentId);
      if (!status.configured) {
        return {
          output:
            "No memory-repository URL configured.\nUse /memory remote set <url> to configure one.",
        };
      }
      const logSection = status.pushLog
        ? `\n\nRecent push log:\n${status.pushLog}`
        : "\n\n(no commits have triggered the hook yet)";
      return {
        output: `Memory-repository URL: ${status.url}${logSection}`,
      };
    }

    case "push": {
      const result = await pushMemoryRemote(agentId);
      if (result.ok) {
        return {
          output: `Pushed ${result.branch} to ${result.url}.\n${result.output}`,
        };
      }
      return { output: `Push failed:\n${result.output}` };
    }

    case "":
    case undefined:
    case "help":
      return { output: HELP_TEXT };

    default:
      return {
        output: `Unknown subcommand '${subcommand}'.\n\n${HELP_TEXT}`,
      };
  }
}
