import { CollectionMode } from '~/shared/utils/prisma/enums';

/**
 * Whether a collection's image feed lets a wide image span two columns, as `/images` does (still
 * behind the `masonryLandscapeSpan` flag). A contest keeps one entry per column, so no entry looks
 * promoted while it is being judged.
 */
export const collectionFeedSpansLandscape = (collection: { mode?: CollectionMode | null }) =>
  collection.mode !== CollectionMode.Contest;
