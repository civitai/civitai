/**
 * App store — a developer's TRACK RECORD on a listing page: how many of their apps this viewer
 * could find in the store, and the counted reviews on those apps ("4 apps · 12 reviews").
 *
 * 🔴 "THEIR APPS" MEANS STORE-VISIBLE TO THIS VIEWER, and it is stated ONCE, by reusing the
 * store grid's own predicate (`storeEligibilityWhere` + `listingLevelVisibilityFilter`) with the
 * developer as one more term — the same reuse `app-listing-forks.service.ts` makes. So a private,
 * draft, pending, rejected, removed, never-deployed, mature-gated or out-of-scope listing is in
 * neither the count nor the review sum, and the number agrees with the developer's
 * "More by this developer" rail and profile Apps tab, which read `listAvailableListings` under
 * the same predicate.
 *
 * Reviews are the metric rollup's recommend + not-recommend counts, the same pair the listing
 * card's `reviewCount` reads.
 *
 * CACHED through `queryCache` for `CacheTTL.sm` under `APP_LISTING_CATALOG_TAG`, so every
 * catalog bust (approve, delist, relist, a level change) clears it with the grid. The viewer
 * axes that decide which ROWS count — scope, audience floor, host and the mature state — are
 * literal key segments, as in the catalog's `catalogPageCache`. The developer id is a bound
 * parameter in the hashed statement instead: the literal key is also the `cache_name` label on
 * the cache hit/miss counters, and a per-user segment would make that label unbounded. The
 * review rollup's writers do not bust (see the tag's header), so the review sum can lag by one
 * TTL window.
 *
 * 🔴 MANUAL-APPLY COLUMN. `visibility` may not exist yet: a missing column re-runs the
 * pre-feature level predicate (`al.status = 'approved'`), the fallback the store grid uses.
 */

import { Prisma } from '@prisma/client';

import { CacheTTL } from '~/server/common/constants';
import { dbRead } from '~/server/db/client';
import type { DeveloperTrackRecord } from '~/server/schema/blocks/app-listing-read.schema';
import type { StoreVisibilityScope } from '~/server/services/app-blocks-flag';
import { APP_LISTING_CATALOG_TAG } from '~/server/services/blocks/app-listing-cache.constants';
import { isMissingColumnError } from '~/server/services/blocks/app-listing-source-repo.service';
import { matureRatingsAllowed } from '~/server/services/blocks/app-listing-store-gate';
import { VISIBILITY_READ_DEGRADED_EVENT } from '~/server/services/blocks/app-listing-visibility.service';
import {
  listingLevelVisibilityFilter,
  storeEligibilityWhere,
} from '~/server/services/blocks/app-listing.service';
import { noteDegradedRead } from '~/server/services/blocks/degraded-read-log';
import { queryCache } from '~/server/utils/cache-helpers';
import type { ListingAudienceFloor } from '~/shared/utils/app-listing-visibility';
import { narrowStoreScope } from '~/shared/utils/store-visibility-scope';
import type { SessionUser } from '~/types/session';

export async function getDeveloperTrackRecord(args: {
  userId: number;
  scope: StoreVisibilityScope;
  floor: ListingAudienceFloor;
  redCapable: boolean;
  /** The viewer's browsing level: an r/x app counts only when it includes that rating. */
  viewerBrowsingLevel: number | null | undefined;
}): Promise<DeveloperTrackRecord> {
  // Keyed on every mature rating the predicate reads (`listingMatureFilter`).
  const mature = matureRatingsAllowed(args.redCapable, args.viewerBrowsingLevel);
  const cached = queryCache(
    dbRead,
    `appListingDeveloperTrackRecord:${args.scope}:${args.floor}:${
      args.redCapable ? 'red' : 'sfw'
    }:m${mature.r ? 'r' : '-'}${mature.x ? 'x' : '-'}${mature.xxx ? 'X' : '-'}`,
    'v1'
  );

  const run = (levelFilter: Prisma.Sql) =>
    cached<{ appCount: number; reviewCount: number }[]>(
      Prisma.sql`
    SELECT count(*)::int AS "appCount",
      COALESCE(sum(COALESCE(m.thumbs_up_count, 0) + COALESCE(m.thumbs_down_count, 0)), 0)::int
        AS "reviewCount"
    FROM app_listings al
    LEFT JOIN app_listing_metrics m ON m.app_listing_id = al.id
    LEFT JOIN app_blocks ab ON ab.id = al.app_block_id
    WHERE ${storeEligibilityWhere({
      levelFilter,
      kind: null,
      category: null,
      mature,
      scope: args.scope,
      userId: args.userId,
    })}
  `,
      { ttl: CacheTTL.sm, tag: [APP_LISTING_CATALOG_TAG] }
    );

  const rows = await run(listingLevelVisibilityFilter(args.floor)).catch((err: unknown) => {
    if (!isMissingColumnError(err)) throw err;
    noteDegradedRead(VISIBILITY_READ_DEGRADED_EVENT, err);
    return run(Prisma.sql`al.status = 'approved'`);
  });
  const row = rows[0];
  return {
    appCount: Number(row?.appCount ?? 0),
    reviewCount: Number(row?.reviewCount ?? 0),
  };
}

/**
 * How many of `userId`'s apps THIS viewer could find in the store, for the profile overview
 * (`userProfile.overview` → `storeAppCount`), which decides whether the profile shows its Apps
 * tab. `null` when the store is dark for the viewer (scope `none`).
 *
 * 🔴 IT IS {@link getDeveloperTrackRecord}'s `appCount`, NOT A SECOND COUNT. The profile tab used
 * to ask `appListings.getDeveloperTrackRecord` for it as a separate request; this answers the
 * same question through the same function, so the tab and the listing page's "N apps" line
 * cannot disagree.
 *
 * 🔴 PER VIEWER, AND NEVER INSIDE THE OVERVIEW'S SHARED CACHE. The overview's counts are cached
 * per profile and shared by every viewer of a variant (`getUserContentOverview`), while this
 * number depends on the viewer's store scope, audience floor, host and mature state. So the
 * overview handler adds it to the payload AFTER the shared cache, per request, and the cache
 * that does apply is `getDeveloperTrackRecord`'s own, keyed on exactly those viewer axes.
 *
 * The gates are resolved here rather than by the store read middleware, the way the post-detail
 * app chip resolves them (`readAppChip`), and the applied scope is recorded under its own
 * entrypoint label so this non-store read stays legible next to the store reads.
 */
export async function getStoreAppCountForViewer(args: {
  userId: number;
  user: SessionUser | undefined;
  redCapable: boolean;
  viewerBrowsingLevel: number | null | undefined;
}): Promise<number | null> {
  const [{ resolveStoreVisibilityScope, resolveViewerAudienceFloor }, { recordStoreScopeApplied }] =
    await Promise.all([
      import('~/server/services/app-blocks-flag'),
      import('~/server/prom/store-scope.metrics'),
    ]);
  const [rawScope, floor] = await Promise.all([
    resolveStoreVisibilityScope({ user: args.user }),
    resolveViewerAudienceFloor({ user: args.user }),
  ]);
  recordStoreScopeApplied(rawScope as string | undefined, 'profile-overview', floor);
  const scope = narrowStoreScope(rawScope);
  if (scope === 'none') return null;
  const { appCount } = await getDeveloperTrackRecord({
    userId: args.userId,
    scope,
    floor,
    redCapable: args.redCapable,
    viewerBrowsingLevel: args.viewerBrowsingLevel,
  });
  return appCount;
}
