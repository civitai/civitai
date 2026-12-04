import { dbRead } from '~/server/db/client';
import type { ListingAssetKind } from '~/server/schema/blocks/app-listing.schema';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';

// Apart from app-listing-assets, which imports app-access: app-access reads scan states here
// (docs/dev/import-cycles.md).

export type AssetScanStatus = 'scanned' | 'pending' | 'blocked';

/**
 * THE `Image.ingestion` → {@link AssetScanStatus} MAPPING, in one place.
 *
 * Shared so every caller maps `ingestion` the same way. A null/undefined `ingestion` (no
 * Image row) returns `null`, and each caller decides what that means: app-listing-assets'
 * `getListingAssets` shows nothing, its `getAssetScanStatuses` and `assertAssetsScanClean`
 * treat it as `pending`, and `loadListingAssetScansBatch` drops the entry.
 */
export function assetScanStatusFromIngestion(
  ingestion: string | null | undefined
): AssetScanStatus | null {
  if (ingestion == null) return null;
  if (ingestion === ImageIngestionStatus.Scanned) return 'scanned';
  if (ingestion === ImageIngestionStatus.Blocked) return 'blocked';
  return 'pending';
}

/**
 * One attached asset's scan state, tagged with the slot it occupies.
 *
 * 🔴 STRUCTURALLY IDENTICAL TO `listing-problems::ListingAssetScan`. The two are pinned
 * mutually-assignable by
 * `app-listing-assets.scan-batch.test.ts` — a compile-time seam guard, because a
 * structural match is exactly the kind of agreement that decays silently.
 *
 * `kind` reuses the SCHEMA's `ListingAssetKind` rather than restating the union.
 */
export type ListingAssetScanEntry = {
  kind: ListingAssetKind;
  status: AssetScanStatus;
  nsfwLevel?: number | null;
};

/** The per-listing asset ids a batched scan read starts from. */
export type ListingScanSubject = { id: string; iconId: number | null; coverId: number | null };

/** A minimal reader satisfying the two batched queries below (`dbRead` / `dbWrite` / a `tx`). */
type ListingScanBatchReader = {
  appListingScreenshot: {
    findMany: (args: {
      where: { appListingId: { in: string[] }; imageId: { not: null } };
      select: { appListingId: true; imageId: true };
    }) => Promise<{ appListingId: string; imageId: number | null }[]>;
  };
  image: {
    findMany: (args: {
      where: { id: { in: number[] } };
      select: { id: true; ingestion: true; nsfwLevel: true };
    }) => Promise<{ id: number; ingestion: string | null; nsfwLevel: number | null }[]>;
  };
};

/**
 * Resolve every listing's attached-asset scan states for a WHOLE PAGE of listings, in
 * TWO batched queries — regardless of how many listings the page holds.
 *
 * 🔴 THE BATCHING IS THE ENTIRE POINT, and it is why this exists instead of calling
 * app-listing-assets' `getListingAssets` per row. That function is the single-listing read: it
 * does two queries PER LISTING, so driving `/apps/mine` through it would be a per-row
 * fan-out. Here the screenshot ids for all N listings come back in ONE
 * `appListingScreenshot.findMany`, every asset Image id across the page is collected into
 * ONE `image.findMany`, and the grouping is done in memory. N listings ⇒ 2 queries, not
 * 2N.
 *
 * 🔴 READS THE REPLICA BY DEFAULT, unlike app-listing-assets' `getAssetScanStatuses` (which reads the
 * PRIMARY because it backs a poll the author is watching tick over in real time). This
 * backs a LIST read whose whole purpose is to be cheap; a few seconds of replica lag on
 * "is this icon still scanning" is the correct trade, and sending a page-sized `IN (…)`
 * to the primary is not.
 *
 * The `imageId: { not: null }` screenshot filter matches the authoritative asset gate
 * (`buildAssetStatus`) and the `_count` the completeness advisory uses: a screenshot row
 * whose Image was deleted has nothing to scan and nothing to display.
 *
 * A `null` icon/cover id contributes NO entry — presence is the completeness gate's job
 * (`checkListingAssetsComplete`), not this one's; and an Image row that has gone
 * missing likewise contributes none, so a deleted asset cannot masquerade as a scan
 * problem. Every listing in `subjects` gets a key in the returned Map (possibly an empty
 * array), so a caller can tell "no problems" from "not looked at".
 */
export async function loadListingAssetScansBatch(
  subjects: ListingScanSubject[],
  db: ListingScanBatchReader = dbRead
): Promise<Map<string, ListingAssetScanEntry[]>> {
  const byListing = new Map<string, ListingAssetScanEntry[]>(subjects.map((s) => [s.id, []]));
  if (subjects.length === 0) return byListing;

  const shots = await db.appListingScreenshot.findMany({
    where: { appListingId: { in: subjects.map((s) => s.id) }, imageId: { not: null } },
    select: { appListingId: true, imageId: true },
  });

  // (listingId, kind, imageId) for every attached asset on the page.
  const tagged: { listingId: string; kind: ListingAssetKind; imageId: number }[] = [];
  for (const s of subjects) {
    if (s.iconId != null) tagged.push({ listingId: s.id, kind: 'icon', imageId: s.iconId });
    if (s.coverId != null) tagged.push({ listingId: s.id, kind: 'cover', imageId: s.coverId });
  }
  for (const s of shots) {
    // Defensive: the query already filters `imageId: { not: null }`, but the filter lives
    // in the DB and this narrowing lives in the type system — they are different claims.
    if (s.imageId == null) continue;
    if (!byListing.has(s.appListingId)) continue;
    tagged.push({ listingId: s.appListingId, kind: 'screenshot', imageId: s.imageId });
  }
  if (tagged.length === 0) return byListing;

  const images = await db.image.findMany({
    where: { id: { in: [...new Set(tagged.map((t) => t.imageId))] } },
    select: { id: true, ingestion: true, nsfwLevel: true },
  });
  const imageById = new Map(images.map((i) => [i.id, i]));

  for (const { listingId, kind, imageId } of tagged) {
    // Absent Image row ⇒ no entry (see the doc above), NOT a `pending` invented out of a
    // deleted row — that would make `scanning-media` latch forever on a dead FK.
    const image = imageById.get(imageId);
    const status = assetScanStatusFromIngestion(image?.ingestion);
    if (status == null) continue;
    byListing.get(listingId)?.push({ kind, status, nsfwLevel: image?.nsfwLevel ?? null });
  }
  return byListing;
}
