/**
 * Long-lived background work (script Monitors) keeps calling tools against the
 * turn-scoped execution context it launched from. The TUI releases that context
 * when the turn ends, and the store evicts the oldest contexts, so a holder
 * retains the context here; release and eviction defer until the last holder
 * lets go.
 *
 * This module holds the counts only. Deciding what a deferred release *does*
 * belongs to the owner of the execution-context store: `releaseRetainedToolContext`
 * reports whether one is now due, and the caller runs it.
 */
const holders = new Map<string, number>();
const deferredReleases = new Set<string>();
/**
 * What a due deferred release actually does: delete the stored snapshot. The
 * execution-context store owns that delete, so it installs this once at startup
 * rather than having this module import it back (that would be a cycle).
 */
let releaser: ((contextId: string) => void) | undefined;

export function setRetainedContextReleaser(
  fn: ((contextId: string) => void) | undefined,
): void {
  releaser = fn;
}

export function retainToolContext(contextId: string): void {
  holders.set(contextId, (holders.get(contextId) ?? 0) + 1);
}

/**
 * Returns true when a deferred release is now due, and runs it. Callers can
 * still act on `true`, but the release itself must not be repeated.
 */
export function releaseRetainedToolContext(contextId: string): boolean {
  const count = (holders.get(contextId) ?? 0) - 1;
  if (count > 0) {
    holders.set(contextId, count);
    return false;
  }
  holders.delete(contextId);
  if (!deferredReleases.delete(contextId)) return false;
  releaser?.(contextId);
  return true;
}

export function isToolContextRetained(contextId: string): boolean {
  return holders.has(contextId);
}

/** Records a release requested while the context is retained. */
export function deferToolContextRelease(contextId: string): boolean {
  if (!holders.has(contextId)) return false;
  deferredReleases.add(contextId);
  return true;
}
