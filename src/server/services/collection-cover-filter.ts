import type { Context } from '~/server/createContext';
import { credentialViews } from '~/server/services/oauth/enforce-token-scope';
import { getRequestImageFilter } from '~/server/services/blocked-browsing-tags.service';
import {
  isCoverWithinBrowsingLevel,
  withServableCovers,
} from '~/server/services/collection-cover-visibility';
import { relatedPostsBrowsingLevel } from '~/server/utils/browsing-level';

type CoverCheckImage = {
  id: number;
  userId: number;
  nsfwLevel?: number | null;
  tosViolation?: boolean | null;
  poi?: boolean | null;
  minor?: boolean | null;
  tags: { tag: { id: number } }[];
};

/**
 * `rows` with `image` set to null where the viewer may not see the cover: not servable to them, its
 * rating or ToS state outside the clamped level, or excluded by their browsing-settings rules.
 */
export async function filterCollectionCovers<
  T extends { id: number; userId: number; image?: CoverCheckImage | null }
>(
  rows: T[],
  ctx: Context,
  requestedBrowsingLevel?: number,
  // The caller's filter, when it already built one for other images.
  showsImage?: Awaited<ReturnType<typeof getRequestImageFilter>>
): Promise<T[]> {
  const browsingLevel = relatedPostsBrowsingLevel(ctx, requestedBrowsingLevel);
  showsImage ??= await getRequestImageFilter(ctx, requestedBrowsingLevel);
  const coverViewer = credentialViews(ctx).asOwner ? ctx.user : undefined;
  return (await withServableCovers(rows, coverViewer)).map((row) =>
    row.image &&
    (!isCoverWithinBrowsingLevel(row.image, browsingLevel) ||
      !showsImage({ ...row.image, tags: row.image.tags.map((t) => t.tag) }))
      ? ({ ...row, image: null } as T)
      : row
  );
}
