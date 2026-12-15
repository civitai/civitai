import { dbRead } from '~/server/db/client';
import { appContentRating } from '~/server/registry-adapter/entities';
import {
  isLevelWithinCeiling,
  listingRatingMediaCeiling,
} from '~/server/services/blocks/listing-media-audience';

/**
 * The media ceiling for an app's PUBLISHED outputs (bare images carrying
 * `blockPublishedAppId`): every level up to the app's content rating. The rating
 * is the one the app is published under (`appContentRating`: the listing's if set,
 * else its block's). Unknown rating, no `app_blocks` row (a dev-tunnel token's
 * synthetic `appBlockId`) or a block of another app all fail closed to PG.
 */
export async function appPublishedRatingCeiling(claims: {
  appId: string;
  appBlockId: string;
}): Promise<number> {
  const [block, listing] = await Promise.all([
    dbRead.appBlock.findUnique({
      where: { id: claims.appBlockId },
      select: { appId: true, contentRating: true },
    }),
    dbRead.appListing.findUnique({
      where: { appBlockId: claims.appBlockId },
      select: { contentRating: true },
    }),
  ]);
  if (!block || block.appId !== claims.appId) return listingRatingMediaCeiling(null);
  return listingRatingMediaCeiling(
    appContentRating({ listing: { contentRating: listing?.contentRating ?? null }, block })
  );
}

/**
 * Whether a published output's level may be shown to others under `appCeiling`. An unrated
 * output (level 0) is not.
 */
export function isWithinAppRating(nsfwLevel: number, appCeiling: number): boolean {
  return nsfwLevel !== 0 && isLevelWithinCeiling(nsfwLevel, appCeiling);
}

/** The refusal a block reads when it posts a published output rated above its app. */
export const APP_RATING_EXCEEDED = 'APP_RATING_EXCEEDED';
