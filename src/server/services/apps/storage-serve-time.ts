/**
 * App Storage SERVE-TIME MIGRATIONS, the reader: a production read returns each document carried
 * from the major it was written under (the document's `schema_major`, the write stamp) to its
 * collection's CURRENT major, through the published steps (`applyMajorChain`). The stored body is
 * never rewritten. Behind the per-app Flipt flag `app-blocks-storage-serve-time` (default off);
 * the storage route decides when a read is served (`doc-store-api.ts`) and the store applies
 * {@link serveAtCurrentMajor}'s body to each row it reads (`DocCollection.serve`).
 *
 * Forward only: the current major is the newest, so a body is never carried down.
 *
 * NEVER REFUSES A READ. Every body whose stamp gives no forward chain is served AS STORED, and the
 * anomalous ones are logged:
 *   - unstamped (NULL): written before stamping, or by a write that could not resolve its major.
 *     Served as stored, as every body was before this flag, until a backfill stamps it (P2c-2b).
 *   - stamped at the current major: as stored (nothing to carry).
 *   - stamped ABOVE the current major (`stamp_ahead`): a late hold at approve restored the prior
 *     manifest after writes were stamped with the new one. Those bodies were validated against the
 *     newer schema, so as stored is the shape they were written in; `applyMajorChain` would throw.
 *   - a stamp that is no major (`stamp_invalid`, below 1 or not an integer), or a chain that throws
 *     (`chain_failed`): as stored.
 * A carried body over `DOC_STORE_BOUNDS.docBytes` is served and logged (`oversized`): the cap
 * binds stored bytes, and a write of that body back is refused `too_large`.
 *
 * A body the erase purge rewrote keeps its stamp with the erased field gone, and is served exactly
 * as the unpurged body would be: the erasing major's step is a `remove` of that field. A body that
 * holds the erased value under an older path (an earlier major renamed it) is not purged but
 * reported (`moved_by_chain`), and the chain still hides it from every served read.
 *
 * Moderation tooling reads the stored body (`SQL_MOD_GET`), never this.
 */
import { logToAxiom } from '~/server/logging/client';
import { docJsonBytes } from '~/server/services/apps/doc-store';
import type { ServedChain } from '~/server/services/apps/doc-store-schema-major';
import type { DocServe } from '~/server/services/apps/doc-store.types';
import { DOC_STORE_BOUNDS } from '~/server/services/apps/doc-store.types';
import { isAppFlagOn, readAppFlag } from '~/server/services/apps/storage-run-shared';
import { applyMajorChain } from '~/server/services/apps/storage-schema-majors';
import { createKeyedLogThrottle } from '~/server/utils/keyed-log-throttle';

/** What became of one stored body. */
export type ServeOutcome =
  | 'unstamped'
  | 'current'
  | 'migrated'
  | 'stamp_ahead'
  | 'stamp_invalid'
  | 'chain_failed';

export type ServedBody = { data: Record<string, unknown>; outcome: ServeOutcome };

/**
 * One stored body at the collection's current major (pure; never throws; `data` is not changed).
 */
export function servedBody(
  chain: ServedChain,
  data: Record<string, unknown>,
  stamp: number | null
): ServedBody {
  const asStored = (outcome: ServeOutcome): ServedBody => ({ data, outcome });
  if (stamp === null) return asStored('unstamped');
  if (!Number.isSafeInteger(stamp) || stamp < 1) return asStored('stamp_invalid');
  if (stamp === chain.current) return asStored('current');
  if (stamp > chain.current) return asStored('stamp_ahead');
  try {
    return { data: applyMajorChain(chain, data, stamp, chain.current), outcome: 'migrated' };
  } catch {
    return asStored('chain_failed');
  }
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
  /**
   * Documents with this event since the last line for the same key (this one included). Always 1
   * for `oversized`: a carried body is measured only when its line would be written.
   */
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
 * every anomalous outcome logged, throttled per (app, collection, event). A carried body is sized
 * (`docJsonBytes`, the write path's measure) only when an `oversized` line would be written.
 */
export function createServeAtCurrentMajor(deps: {
  log?: (e: ServeLogEvent) => void;
  now?: () => number;
  /** A carried body's size, in the cap's unit (default `docJsonBytes` of its JSON). */
  measure?: (data: Record<string, unknown>) => number;
}) {
  const log = deps.log ?? defaultLog;
  const now = deps.now ?? Date.now;
  const measure = deps.measure ?? ((data) => docJsonBytes(JSON.stringify(data)));
  const throttle = createKeyedLogThrottle({ windowMs: SERVE_LOG_INTERVAL_MS, maxKeys: 10_000 });
  const keyOf = (e: Pick<ServeLogEvent, 'appBlockId' | 'collection' | 'event'>) =>
    `${e.appBlockId}\u0000${e.collection}\u0000${e.event}`;
  const note = (e: Omit<ServeLogEvent, 'count'>) => {
    const slot = throttle.take(keyOf(e), now());
    if (slot.log) log({ ...e, count: slot.suppressed + 1 });
  };
  return (chain: ServedChain, at: { appBlockId: string; collection: string }): DocServe => ({
    body(data, stamp) {
      const served = servedBody(chain, data, stamp);
      const base = { ...at, stamp, current: chain.current };
      if (LOGGED.has(served.outcome)) {
        note({ ...base, event: served.outcome as ServeLogEvent['event'] });
      }
      if (
        served.outcome === 'migrated' &&
        throttle.due(keyOf({ ...at, event: 'oversized' }), now()) &&
        measure(served.data) > DOC_STORE_BOUNDS.docBytes
      ) {
        note({ ...base, event: 'oversized' });
      }
      return served.data;
    },
  });
}

/** The production serve, logging to Axiom. */
export const serveAtCurrentMajor = createServeAtCurrentMajor({});

/**
 * Whether reads of an app's production documents are served (`app-blocks-storage-serve-time`).
 * FAIL-SAFE for reads: unreadable answers false, and the read serves the stored body.
 */
export function isServeTimeOn(appBlockId: string): Promise<boolean> {
  return isAppFlagOn('APP_BLOCKS_STORAGE_SERVE_TIME', appBlockId);
}

/**
 * The same flag read FAIL-CLOSED (`readAppFlag`), for the decisions that would otherwise rewrite
 * stored bodies in place: approve's data plan and a run's data ops. null: could not be read, so
 * neither is taken.
 */
export function readServeTime(appBlockId: string): Promise<boolean | null> {
  return readAppFlag('APP_BLOCKS_STORAGE_SERVE_TIME', appBlockId);
}
