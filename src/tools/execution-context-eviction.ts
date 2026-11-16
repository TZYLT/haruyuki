/**
 * Eviction policy for the bounded execution-context store in `manager.ts`.
 *
 * The store keeps turn-scoped tool execution snapshots in a process-global map
 * shared by the TUI, the listener and the headless runner, and must stay
 * bounded. The oldest entry normally goes first — except one a long-lived holder
 * retained (a script Monitor keeps calling tools after the turn ended). Deleting
 * a retained snapshot makes that holder's next call fail with "unknown
 * execution context", so the sweep skips retained ids and takes the oldest
 * unretained one instead.
 *
 * Skipping can leave the map above its limit while every remaining entry is
 * retained. That is the correct trade: the live-holder count is the real bound
 * (one per running Monitor), and the next save evicts as soon as a holder lets
 * go. The function returns whether it removed anything so a caller can observe
 * the full-retained case without re-scanning the map.
 */
import { isToolContextRetained } from "./tool-context-retention";

export function evictOldestUnretainedContext<T>(
  contexts: Map<string, T>,
  isRetained: (contextId: string) => boolean = isToolContextRetained,
): boolean {
  for (const contextId of contexts.keys()) {
    if (isRetained(contextId)) continue;
    contexts.delete(contextId);
    return true;
  }
  return false;
}
