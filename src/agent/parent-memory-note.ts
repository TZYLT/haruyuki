/**
 * Parent-memory pointer for subagents.
 *
 * A subagent's own `MEMORY_DIR` (and its memory directory reminder) points at
 * its own memory tree — the parent's memory is never exported to it. The
 * cross-agent shell guard does keep the parent's memory root inside the
 * writable roots, so "read the parent's memory" is technically possible but
 * not discoverable: nothing tells the child where that tree lives.
 *
 * D8 decided this stays a *pointer*, not a sandbox change: build a short note
 * naming the parent agent, its memory root, and the file tools to read it
 * with. Whether the shell sandbox permits a `Bash` path into that tree is not
 * guaranteed, so the note steers the model to Read/Glob instead.
 */

import { statSync } from "node:fs";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Build the parent-memory note for `parentAgentId`.
 *
 * Returns `undefined` when there is no parent id or when the parent's memory
 * directory does not exist — a note pointing at a missing directory would
 * just produce failed reads. Never throws: callers embed the note in system
 * reminders and prompts, where a filesystem hiccup must not take the turn
 * down.
 */
export function buildParentMemoryNote(
  parentAgentId: string,
  memoryRoot?: string,
): string | undefined {
  const agentId = parentAgentId?.trim();
  if (!agentId) return undefined;

  let root: string;
  try {
    root = memoryRoot?.trim() || getScopedMemoryFilesystemRoot(agentId);
  } catch {
    return undefined;
  }
  if (!root || !isDirectory(root)) return undefined;

  return `**Parent memory (treat as read-only)**: agent \`${agentId}\` keeps its memory at \`${root}\`. Inspect it with the Read and Glob tools; do not use Bash — the shell sandbox may deny access to another agent's memory directory.`;
}
