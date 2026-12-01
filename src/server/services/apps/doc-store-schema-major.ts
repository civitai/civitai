// The schema major a production document write is stamped with: the collection's current major,
// derived by the shared rule (`storage-schema-majors.ts`) from the app's approved manifest history
// plus its enforced manifest — the same history, in the same order, the registry adapter derives
// its majors from. The store itself never reads the main database; its callers resolve the major
// here and hand it over on the collection (`DocCollection.schemaMajor`).
//
// Cached per app, keyed on the enforced manifest's REVISION (`app_blocks.updated_at`, which every
// write of the row bumps, an approve's manifest write and a rollback's included), so a write
// normally costs a map lookup and the manifest itself is never serialised or kept: an entry holds
// only the derivation (each collection's majors and steps) and each declared collection's
// `ServedChain`. Concurrent misses for one revision share a single derivation. A failure
// to derive never refuses the write: the major is then `null` (not known), and the error is
// logged.
//
// EXACT: the serve-time chain is applied to a body from the major it was stamped with, and its
// `remove` is unconditional, so a stamp one major too low drops a value the app wrote. The major
// is therefore a function of the revision alone ({@link approvedAsOf}):
//   - the history is read from the PRIMARY, never a replica ({@link readApprovedHistory}). A
//     lagging replica can lack an approval that precedes the enforced manifest (the runner reads
//     that manifest from the primary), and the derivation would then merge two majors into one;
//   - only the approvals reviewed at or before the revision count (`approvedAsOf`, applied by
//     `manifestHistoryAsOf` in `storage-schema-majors.ts`, the one function every served
//     derivation goes through).
//   Rows reviewed at or before a revision do not change afterwards, so an entry cached for a
//   revision stays exact.
//
// SERVE TIME: the same cached derivation also gives each collection's chain
// ({@link CollectionMajorsResolver.servedChain}), so the major a write is stamped with and the
// chain a read is served through are, for one revision, the same derivation.
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type {
  ApprovedManifest,
  CollectionMajors,
  EnforcedManifest,
  MajorDerivation,
} from '~/server/services/apps/storage-schema-majors';
import {
  currentCollectionMajors,
  deriveCollectionMajors,
  manifestHistoryAsOf,
  revisionTime,
} from '~/server/services/apps/storage-schema-majors';

export type { EnforcedManifest } from '~/server/services/apps/storage-schema-majors';
export { approvedAsOf } from '~/server/services/apps/storage-schema-majors';

/** The enforced manifest of an `app_blocks` row read with `manifest` and `updatedAt`. */
export function enforcedManifestOf(
  row: { manifest: unknown; updatedAt?: Date | null } | null | undefined
): EnforcedManifest | undefined {
  if (!row) return undefined;
  return { manifest: row.manifest, revision: row.updatedAt?.toISOString() ?? null };
}

export type SchemaMajorResolver = (args: {
  appBlockId: string;
  /** The enforced manifest the caller resolved the collection from. None: no major. */
  head: EnforcedManifest | undefined;
  collection: string;
}) => Promise<number | null>;

/**
 * What a served read needs of one collection ({@link CollectionMajorsResolver.servedChain}): its
 * current major (the major a body is served at) and every major's schema and steps, the input of
 * `applyMajorChain`.
 */
export type ServedChain = { current: number } & Pick<CollectionMajors, 'majors' | 'migrations'>;

export type ServedChainResolver = (
  args: Parameters<SchemaMajorResolver>[0]
) => Promise<ServedChain | null>;

export type CollectionMajorsResolver = {
  /** The major a production write of the collection is stamped with; null when not known. */
  schemaMajor: SchemaMajorResolver;
  /** The collection's chain for a served read; null when not known (the read serves as stored). */
  servedChain: ServedChainResolver;
  /**
   * The whole derivation for the app at `head` (the record export's schema claims), from the same
   * cache. Rejects when it cannot be derived.
   */
  derivation: (args: { appBlockId: string; head: EnforcedManifest }) => Promise<MajorDerivation>;
};

/** Apps whose derivation is kept; the oldest is dropped past this. */
const CACHE_APPS = 1000;

/** One revision's derivation, as kept: the derivation, and each declared collection's chain. */
type Derived = { derivation: MajorDerivation; chains: ReadonlyMap<string, ServedChain> };

export function createCollectionMajorsResolver(deps: {
  /** The app's approved publish requests, any order ({@link readApprovedHistory}). */
  readApproved: (appBlockId: string) => Promise<ApprovedManifest[]>;
  onError?: (err: unknown, appBlockId: string) => void;
}): CollectionMajorsResolver {
  // appBlockId → the derivation for one revision of its enforced manifest.
  const cache = new Map<string, { revision: string; derived: Promise<Derived> }>();

  async function derive(appBlockId: string, head: EnforcedManifest): Promise<Derived> {
    const approved = (await deps.readApproved(appBlockId)) ?? [];
    const derivation = deriveCollectionMajors(manifestHistoryAsOf(approved, head));
    const chains = new Map<string, ServedChain>();
    for (const [name, current] of currentCollectionMajors(derivation)) {
      const c = derivation.collections.get(name);
      if (c) chains.set(name, { current, majors: c.majors, migrations: c.migrations });
    }
    return { derivation, chains };
  }

  function derivedFor(appBlockId: string, head: EnforcedManifest): Promise<Derived> {
    if (revisionTime(head.revision) === null) return derive(appBlockId, head);
    const hit = cache.get(appBlockId);
    if (hit && hit.revision === head.revision) return hit.derived;
    const entry = { revision: head.revision as string, derived: derive(appBlockId, head) };
    cache.delete(appBlockId);
    cache.set(appBlockId, entry);
    if (cache.size > CACHE_APPS) cache.delete(cache.keys().next().value as string);
    // A failed derivation is not kept: the next call tries again.
    entry.derived.catch(() => {
      if (cache.get(appBlockId) === entry) cache.delete(appBlockId);
    });
    return entry.derived;
  }

  async function chainOf(args: Parameters<SchemaMajorResolver>[0]): Promise<ServedChain | null> {
    if (!args.head) return null;
    try {
      return (await derivedFor(args.appBlockId, args.head)).chains.get(args.collection) ?? null;
    } catch (err) {
      deps.onError?.(err, args.appBlockId);
      return null;
    }
  }

  return {
    schemaMajor: async (args) => (await chainOf(args))?.current ?? null,
    servedChain: chainOf,
    derivation: async ({ appBlockId, head }) => (await derivedFor(appBlockId, head)).derivation,
  };
}

/**
 * 🔴 An app's approved publish requests from the PRIMARY, whichever database the enforced manifest
 * came from (see EXACT above), as `manifestHistoryAsOf` takes them. The one read of the history
 * for every site-side derivation a stamp or a served body depends on.
 */
export function readApprovedHistory(appBlockId: string): Promise<ApprovedManifest[]> {
  // primary: a replica can lack an approval the enforced manifest came after (EXACT above).
  return dbWrite.appBlockPublishRequest.findMany({
    where: { appBlockId, status: 'approved' },
    select: { id: true, manifest: true, reviewedAt: true },
  });
}

/** The production resolver. The history is read once per app and revision. */
export const collectionMajors: CollectionMajorsResolver = createCollectionMajorsResolver({
  readApproved: readApprovedHistory,
  onError: (err, appBlockId) => {
    logToAxiom(
      {
        name: 'app-blocks-doc-store-schema-major-failed',
        type: 'error',
        appBlockId,
        message: err instanceof Error ? err.message : String(err),
      },
      'app-blocks'
    );
  },
});

export const resolveSchemaMajor: SchemaMajorResolver = collectionMajors.schemaMajor;
export const resolveServedChain: ServedChainResolver = collectionMajors.servedChain;
