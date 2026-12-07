import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLedgerExtension, type LedgerDependencies } from "./ledger/index.ts";
import { createSpliceExtension, type SpliceDependencies } from "./splice/index.ts";

export interface GraftDependencies {
  ledger?: LedgerDependencies;
  splice?: SpliceDependencies;
}

/**
 * Root pi-graft extension: mounts BOTH halves unconditionally.
 * Each half enforces its own `pi-graft.json` toggle internally
 * (`ledger.enabled` / `splice.enabled`); the root never gates mounting
 * so `./ledger` and `./splice` stay independently loadable.
 */
export function createGraftExtension(deps: GraftDependencies = {}) {
  const mountLedger = createLedgerExtension(deps.ledger);
  const mountSplice = createSpliceExtension(deps.splice);

  return function piGraft(pi: ExtensionAPI): void {
    mountLedger(pi);
    mountSplice(pi);
  };
}

export default createGraftExtension();

export { createLedgerExtension, type LedgerDependencies } from "./ledger/index.ts";
export { createSpliceExtension, type SpliceDependencies } from "./splice/index.ts";
export {
  ENTRY_CUSTOM_TYPE,
  ENTRY_SCHEMA_VERSION,
  LEGACY_ENTRY_CUSTOM_TYPES,
  findLatestEntry,
  isEntryCustomType,
  isGraftEntryV1,
  mergeGraftFields,
  reduceGraftEntries,
  selectForFork,
  type GraftEntryV1,
  type ReducedGraft,
} from "./shared/schema.ts";
export {
  FLUSH_EVENT,
  LEGACY_FLUSH_EVENTS,
  lastMessageEntryId,
  requestLedgerFlush,
  type FlushRequest,
  type FlushStatus,
} from "./shared/flush.ts";
export { loadConfig, defaultConfig, type GraftConfig } from "./shared/config.ts";
export { loadLineageEntries, extractTailMessages } from "./shared/lineage.ts";
