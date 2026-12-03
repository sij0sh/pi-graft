import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLedgerExtension, type LedgerDependencies } from "./ledger/index.ts";
import { createSpliceExtension, type SpliceDependencies } from "./splice/index.ts";

export interface ReelDependencies {
  ledger?: LedgerDependencies;
  splice?: SpliceDependencies;
}

/**
 * Root pi-reel extension: mounts BOTH halves unconditionally.
 * Each half enforces its own `pi-reel.json` toggle internally
 * (`ledger.enabled` / `splice.enabled`); the root never gates mounting
 * so `./ledger` and `./splice` stay independently loadable.
 */
export function createReelExtension(deps: ReelDependencies = {}) {
  const mountLedger = createLedgerExtension(deps.ledger);
  const mountSplice = createSpliceExtension(deps.splice);

  return function piReel(pi: ExtensionAPI): void {
    mountLedger(pi);
    mountSplice(pi);
  };
}

export default createReelExtension();

export { createLedgerExtension, type LedgerDependencies } from "./ledger/index.ts";
export { createSpliceExtension, type SpliceDependencies } from "./splice/index.ts";
export {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  findLatestEntry,
  isReelEntryV1,
  mergeReelFields,
  reduceReelEntries,
  selectForFork,
  type ReelEntryV1,
  type ReducedReel,
} from "./shared/schema.ts";
export {
  FLUSH_EVENT,
  LEGACY_FLUSH_EVENT,
  lastMessageEntryId,
  requestLedgerFlush,
  type FlushRequest,
  type FlushStatus,
} from "./shared/flush.ts";
export { loadConfig, defaultConfig, type ReelConfig } from "./shared/config.ts";
export { loadLineageEntries, extractTailMessages } from "./shared/lineage.ts";
