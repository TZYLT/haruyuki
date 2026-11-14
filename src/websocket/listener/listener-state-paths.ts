import { join } from "node:path";
import { APP_SUBDIRS, appHomePath } from "@/utils/app-paths";

/**
 * Paths of the listener crash-recovery ledger (`docs/51-6` §1/§2).
 *
 * Every getter resolves on call, never at import time: `appHomePath` reads
 * `HARUYUKI_HOME` / `HOME` per call, so a module-level `const` would freeze the
 * root that happened to be current on import and then disagree with every
 * call-time resolver in the same process. The directory name itself lives only
 * in `APP_SUBDIRS.listenerState`; nothing here spells it.
 *
 * Layer: `websocket/listener/` (bottom-most harness paths go through `utils/`).
 */

/** Directory root of the listener crash-recovery ledger. */
export function getListenerStateDir(): string {
  return appHomePath([APP_SUBDIRS.listenerState]);
}

/** The acknowledged-but-not-yet-consumed ledger (atomic replace). */
export function getInputDispositionPath(): string {
  return join(getListenerStateDir(), "input-disposition.json");
}

/** The tool-execution intent ledger (append-only JSONL). */
export function getPendingToolCallsPath(): string {
  return join(getListenerStateDir(), "pending-tool-calls.jsonl");
}
