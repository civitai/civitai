/**
 * App Storage SERVE-TIME MIGRATIONS, the reader: a production read returns each document carried
 * from the major it was written under (the document's `schema_major`, the write stamp) to its
 * collection's CURRENT major, through the published steps (`applyMajorChain`). The stored body is
 * never rewritten. Behind the per-app Flipt flag `app-blocks-storage-serve-time` (default off);
 * the storage route decides when a read is served (`doc-store-api.ts`) and the store applies
 * {@link serveAtCurrentMajor}'s body to each row it reads (`DocCollection.serve`).
 *
 * Forward only: the current major is the newest, so a body is never carried down. An older major
 * serving a newer document is D2 (the registry streams), not this.
 *
 * NEVER REFUSES A READ. Every body whose stamp gives no forward chain is served AS STORED, and the
 * anomalous ones are logged:
 *   - unstamped (NULL): written before stamping, or by a write that could not resolve its major.
 *     Served as stored, as every body was before this flag; the backfill stamps them.
 *   - stamped at the current major: as stored (nothing to carry).
 *   - stamped ABOVE the current major (`stamp_ahead`): a late hold at approve restored the prior
 *     manifest after writes were stamped with the new one. Those bodies were validated against the
 *     newer schema, so as stored is the shape they were written in; `applyMajorChain` would throw.
 *   - a stamp that is no major (`stamp_invalid`, below 1 or not an integer), or a chain that throws
 *     (`chain_failed`): as stored.
 * A body the chain makes larger than a stored document may be (64 KiB) is served and logged
 * (`oversized`): the cap binds stored bytes, and a write of that body back is refused `too_large`.
 *
 * A body the erase purge (`storage-erase-run.service.ts`) rewrote keeps its stamp with the erased
 * field gone. The chain serves it exactly as it serves the unpurged body: the erasing major's step
 * is a `remove` of that field (a no-op on an absent one), and the purge skips every document whose
 * path an earlier step moved (`moved_by_chain`).
 *
 * Moderation tooling reads the stored body (`SQL_MOD_GET`), never this.
 */
import { logToAxiom } from '~/server/logging/client';
import type { ServedChain } from '~/server/services/apps/doc-store-schema-major';
import type { DocServe } from '~/server/services/apps/doc-store.types';
import { DOC_STORE_BOUNDS } from '~/server/services/apps/doc-store.types';
import { isAppFlagOn } from '~/server/services/apps/storage-run-shared';
import { applyMajorChain } from '~/server/services/apps/storage-schema-majors';

/** What became of one stored body. */
export type ServeOutcome =
  | 'unstamped'
  | 'current'
  | 'migrated'
  | 'stamp_ahead'
  | 'stamp_invalid'
  | 'chain_failed';

export type ServedBody = {
  data: Record<string, unknown>;
  outcome: ServeOutcome;
  /** A `migrated` body over the stored-document cap (`DOC_STORE_BOUNDS.docBytes`). */
  oversized: boolean;
};

/**
 * One stored body at the collection's current major (pure; never throws; `data` is not changed).
 */
export function servedBody(
  chain: ServedChain,
  data: Record<string, unknown>,
  stamp: number | null
): ServedBody {
  const asStored = (outcome: ServeOutcome): ServedBody => ({ data, outcome, oversized: false });
  if (stamp === null) return asStored('unstamped');
  if (!Number.isSafeInteger(stamp) || stamp < 1) return asStored('stamp_invalid');
  if (stamp === chain.current) return asStored('current');
  if (stamp > chain.current) return asStored('stamp_ahead');
  let migrated: Record<string, unknown>;
  try {
    migrated = applyMajorChain(chain, data, stamp, chain.current);
  } catch {
    return asStored('chain_failed');
  }
  return {
    data: migrated,
    outcome: 'migrated',
    oversized: Buffer.byteLength(JSON.stringify(migrated), 'utf8') > DOC_STORE_BOUNDS.docBytes,
  };
}

/** Outcomes that are logged: none of them refuses the read. */
const LOGGED: ReadonlySet<ServeOutcome> = new Set(['stamp_ahead', 'stamp_invalid', 'chain_failed']);

/** At most one log line per (app, collection, event) per this many ms, per process. */
export const SERVE_LOG_INTERVAL_MS = 60_000;

export type ServeLogEvent = {
  appBlockId: string;
  collection: string;
  event: Exclude<ServeOutcome, 'unstamped' | 'current' | 'migrated'> | 'oversized';
  stamp: number | null;
  current: number;
  /** Documents with this event since the last line for the same key (this one included). */
  count: number;
};

function defaultLog(e: ServeLogEvent): void {
  logToAxiom(
    {
      name: 'app-blocks-storage-serve-time',
      type: e.event === 'oversized' ? 'warning' : 'error',
      ...e,
    },
    'app-blocks'
  );
}

/**
 * The store's `DocCollection.serve` for one collection read: {@link servedBody} at `chain`, with
 * every anomalous outcome logged, throttled per (app, collection, event).
 */
export function createServeAtCurrentMajor(deps: {
  log?: (e: ServeLogEvent) => void;
  now?: () => number;
}) {
  const log = deps.log ?? defaultLog;
  const now = deps.now ?? Date.now;
  const last = new Map<string, { at: number; count: number }>();
  const note = (e: Omit<ServeLogEvent, 'count'>) => {
    const key = `${e.appBlockId}\u0000${e.collection}\u0000${e.event}`;
    const t = now();
    const seen = last.get(key);
    if (seen && t - seen.at < SERVE_LOG_INTERVAL_MS) {
      seen.count += 1;
      return;
    }
    last.set(key, { at: t, count: 0 });
    if (last.size > 10_000) last.delete(last.keys().next().value as string);
    log({ ...e, count: (seen?.count ?? 0) + 1 });
  };
  return (chain: ServedChain, at: { appBlockId: string; collection: string }): DocServe => ({
    body(data, stamp) {
      const served = servedBody(chain, data, stamp);
      const base = { ...at, stamp, current: chain.current };
      if (LOGGED.has(served.outcome)) {
        note({ ...base, event: served.outcome as ServeLogEvent['event'] });
      }
      if (served.oversized) note({ ...base, event: 'oversized' });
      return served.data;
    },
  });
}

/** The production serve, logging to Axiom. */
export const serveAtCurrentMajor = createServeAtCurrentMajor({});

/** Whether reads of an app's production documents are served (`app-blocks-storage-serve-time`). */
export function isServeTimeOn(appBlockId: string): Promise<boolean> {
  return isAppFlagOn('APP_BLOCKS_STORAGE_SERVE_TIME', appBlockId);
}
