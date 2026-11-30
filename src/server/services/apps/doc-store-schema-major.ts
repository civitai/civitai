// The schema major a production document write is stamped with: the collection's current major,
// derived by the shared rule (`storage-schema-majors.ts`) from the app's approved manifest history
// plus its enforced manifest — the same history, in the same order, the registry adapter derives
// its majors from. The store itself never reads the main database; its callers resolve the major
// here and hand it over on the collection (`DocCollection.schemaMajor`).
//
// Cached per app, keyed on the enforced manifest's REVISION (`app_blocks.updated_at`, which every
// write of the row bumps, an approve's manifest write and a rollback's included), so a write
// normally costs a map lookup and the manifest itself is never serialised or kept: an entry holds
// only the derived majors. Concurrent misses for one revision share a single derivation. A failure
// to derive never refuses the write: the major is then `null` (not known), and the error is
// logged.
//
// EXACT: the serve-time chain is applied to a body from the major it was stamped with, and its
// `remove` is unconditional, so a stamp one major too low drops a value the app wrote. The major
// is therefore a function of the revision alone ({@link approvedAsOf}):
//   - the history is read from the PRIMARY, never a replica. A lagging replica can lack an
//     approval that precedes the enforced manifest (the runner reads that manifest from the
//     primary), and the derivation would then merge two majors into one;
//   - only the approvals reviewed at or before the revision count. Approve writes a version's
//     `reviewedAt` and then, in the same transaction, the `app_blocks` row (`finaliseOnsiteApprove`),
//     so every approval the enforced manifest came after has `reviewedAt <= updated_at`, and any
//     later one has `reviewedAt` after it. Without the cut, a manifest read just before an approve
//     and a history read just after it put the newer version BEFORE the enforced one, which then
//     reads as a revert and mints a major that does not exist.
//   Rows reviewed at or before a revision do not change afterwards, so an entry cached for a
//   revision stays exact. The cut compares two clocks (each written by the approving process), so
//   it assumes their skew is below the time between two approvals of one app.
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type { ApprovedManifest } from '~/server/services/apps/storage-schema-majors';
import {
  currentCollectionMajors,
  deriveCollectionMajors,
  manifestHistory,
} from '~/server/services/apps/storage-schema-majors';

/** An app's enforced manifest (`app_blocks.manifest`) and the revision of the row it came from. */
export type EnforcedManifest = {
  manifest: unknown;
  /** `app_blocks.updated_at` as an ISO string; null when unknown, which disables caching. */
  revision: string | null;
};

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

/** `Date#toISOString`'s shape, what {@link enforcedManifestOf} writes. */
const ISO_REVISION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * A revision as epoch milliseconds; null when there is none or it is not an ISO timestamp. The
 * shape is checked first: `Date.parse` accepts far more than ISO (it reads `'rev-1'` as a date).
 */
function revisionTime(revision: string | null): number | null {
  if (revision === null || !ISO_REVISION.test(revision)) return null;
  const ms = Date.parse(revision);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The approvals the enforced manifest at `revision` came after: those reviewed at or before it,
 * and those with no `reviewedAt` (rows from before approve stamped it). An unknown revision keeps
 * every approval, as before this cut, and is never cached.
 */
export function approvedAsOf(
  approved: readonly ApprovedManifest[],
  revision: string | null
): ApprovedManifest[] {
  const at = revisionTime(revision);
  if (at === null) return [...approved];
  return approved.filter((r) => r.reviewedAt === null || r.reviewedAt.getTime() <= at);
}

/** Apps whose derivation is kept; the oldest is dropped past this. */
const CACHE_APPS = 1000;

type Majors = ReadonlyMap<string, number>;

export function createSchemaMajorResolver(deps: {
  /** The app's approved publish requests, any order. */
  readApproved: (appBlockId: string) => Promise<ApprovedManifest[]>;
  onError?: (err: unknown, appBlockId: string) => void;
}): SchemaMajorResolver {
  // appBlockId → the majors derived for one revision of its enforced manifest.
  const cache = new Map<string, { revision: string; majors: Promise<Majors> }>();

  async function derive(appBlockId: string, head: EnforcedManifest): Promise<Majors> {
    const approved = approvedAsOf((await deps.readApproved(appBlockId)) ?? [], head.revision);
    return currentCollectionMajors(deriveCollectionMajors(manifestHistory(approved, head.manifest)));
  }

  function majorsFor(appBlockId: string, head: EnforcedManifest): Promise<Majors> {
    if (revisionTime(head.revision) === null) return derive(appBlockId, head);
    const hit = cache.get(appBlockId);
    if (hit && hit.revision === head.revision) return hit.majors;
    const entry = { revision: head.revision as string, majors: derive(appBlockId, head) };
    cache.delete(appBlockId);
    cache.set(appBlockId, entry);
    if (cache.size > CACHE_APPS) cache.delete(cache.keys().next().value as string);
    // A failed derivation is not kept: the next write tries again.
    entry.majors.catch(() => {
      if (cache.get(appBlockId) === entry) cache.delete(appBlockId);
    });
    return entry.majors;
  }

  return async ({ appBlockId, head, collection }) => {
    if (!head) return null;
    try {
      return (await majorsFor(appBlockId, head)).get(collection) ?? null;
    } catch (err) {
      deps.onError?.(err, appBlockId);
      return null;
    }
  };
}

/**
 * The approved history from the PRIMARY, whichever database the enforced manifest came from (see
 * EXACT above). Read once per app and revision.
 */
export const resolveSchemaMajor: SchemaMajorResolver = createSchemaMajorResolver({
  readApproved: (appBlockId) =>
    // primary: a replica can lack an approval the enforced manifest came after (EXACT above).
    dbWrite.appBlockPublishRequest.findMany({
      where: { appBlockId, status: 'approved' },
      select: { id: true, manifest: true, reviewedAt: true },
    }),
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
