import type { NextApiRequest, NextApiResponse } from 'next';
import type { Session } from '~/types/session';
import * as z from 'zod';

import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { ArticleSort } from '~/server/common/enums';
import { getArticles } from '~/server/services/article.service';
import { withPublicAvatar } from '~/server/utils/public-avatar';
import {
  MixedAuthEndpoint,
  handleEndpointError,
  sendRestRateLimited,
} from '~/server/utils/endpoint-helpers';
import { getNextPage } from '~/server/utils/pagination-helpers';
import { checkPublicApiRateLimit } from '~/server/utils/public-api-rate-limit';
import {
  allBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { booleanString, commaDelimitedNumberArray } from '~/utils/zod-helpers';
import { getRegion, isRegionRestricted } from '~/server/utils/region-blocking';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * GET /api/v1/articles — public list/search over articles, edge-cacheable except at `?nsfw=true`,
 * whose body depends on the caller's region and is `private, no-store`.
 *
 * Wraps the EXISTING `getArticles` service (the same function that powers the
 * website's article feed via `articleRouter.getInfinite`). This endpoint serves
 * PUBLIC data only: it ALWAYS evaluates as anonymous (`sessionUser: undefined`)
 * and pins `forceHidePrivate: true`, so the article SET is a pure function of the
 * URL (+ region) — an anonymous caller and any authenticated caller hitting the
 * same URL get byte-identical data. That caller-independence is what makes the
 * `MixedAuthEndpoint` wrapper's `public, s-maxage=300` edge caching safe (no
 * cross-user leak). Nothing here widens or per-user-filters the result:
 * `favorites`/`hidden` (own-engagement) and any owner self-view are NOT accepted.
 * Visibility (published + scanned + non-private) is enforced server-side by the
 * service for the anonymous evaluation.
 *
 * Pagination: composite keyset cursor (the article feed can't use offset paging —
 * ranked sorts need the `(sortValue, id)` tiebreaker). The opaque `cursor` string
 * is `"<v>|<id>"`; the response returns the next one plus a ready-made `nextPage`
 * URL — matching the `{ items, metadata: { nextCursor, nextPage } }` envelope the
 * other public v1 endpoints use.
 */

export const config = {
  api: {
    responseLimit: false,
  },
};

const articlesEndpointSchema = z.object({
  limit: z.preprocess((val) => Number(val), z.number().min(1).max(100)).default(100),
  cursor: z.string().max(100).optional(),
  query: z.string().optional(),
  sort: z.enum(ArticleSort).optional(),
  tags: commaDelimitedNumberArray().optional(),
  username: z.string().optional(),
  nsfw: booleanString().optional(),
});

// Parse the opaque "<v>|<id>" REST cursor back into the service's composite
// keyset cursor. `null` = malformed (→ clean 400); `undefined` = absent.
function parseArticleCursor(
  cursor: string | undefined
): { v: number; id: number } | null | undefined {
  if (!cursor) return undefined;
  const parts = cursor.split('|');
  if (parts.length !== 2) return null;
  const v = Number(parts[0]);
  const id = Number(parts[1]);
  if (!Number.isFinite(v) || !Number.isInteger(id)) return null;
  return { v, id };
}

export default MixedAuthEndpoint(handler, ['GET'], { scope: { anyOf: [TokenScope.ArticlesRead] } });

async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
  user: Session['user'] | undefined
) {
  // Conservative per-client rate limit (before the expensive service call). The
  // limiter keys on CF-Connecting-IP / userId — it only guards the cache-MISS
  // path (varied-query scraping); the response body itself never varies by user.
  const rateLimit = await checkPublicApiRateLimit({ req, family: 'articles', userId: user?.id });
  if (!rateLimit.allowed)
    return sendRestRateLimited(
      res,
      'Rate limit exceeded, please retry shortly.',
      rateLimit.rateLimit
    );

  const parsedParams = articlesEndpointSchema.safeParse(req.query);
  if (!parsedParams.success) return res.status(400).json({ error: parsedParams.error });

  const { limit, cursor, query, sort, tags, username, nsfw } = parsedParams.data;

  const parsedCursor = parseArticleCursor(cursor);
  if (parsedCursor === null) return res.status(400).json({ error: 'Invalid cursor' });

  // Maturity/region ceiling — identical derivation to models/index.ts.
  const region = getRegion(req);
  let browsingLevel = !nsfw ? publicBrowsingLevelsFlag : allBrowsingLevelsFlag;
  if (isRegionRestricted(region)) browsingLevel = sfwBrowsingLevelsFlag;
  // Above SFW, the body depends on the caller's region, which the shared cache does not key on.
  if (nsfw) res.setHeader('Cache-Control', 'private, no-store');

  try {
    const { items, nextCursor } = await getArticles({
      limit,
      cursor: parsedCursor,
      query,
      tags,
      username,
      // AllTime + published: getArticles requires a defined period/periodMode; this
      // pins the extra `publishedAt IS NOT NULL AND status = Published` guard on top
      // of the service's own non-owner visibility gate.
      period: MetricTimeframe.AllTime,
      periodMode: 'published',
      sort: sort ?? ArticleSort.Newest,
      browsingLevel,
      // Always evaluate as anonymous so the article SET is a pure function of the
      // URL (+ region) — auth can never widen or per-user-filter it. Combined with
      // `forceHidePrivate` this yields published + scanned + non-private for
      // everyone, making the response safe to `public`-cache at the edge.
      sessionUser: undefined,
      asModerator: false,
      include: [],
      // Public scriptable surface: NEVER expand to `availability = Private`
      // articles, even when `?username=` is set (which normally lifts the
      // private-drop for owner self-views). Conservative-by-default.
      forceHidePrivate: true,
    });

    const nextCursorStr = nextCursor ? `${nextCursor.v}|${nextCursor.id}` : undefined;
    const { nextPage } = getNextPage({ req, nextCursor: nextCursorStr });

    return res.status(200).json({
      // `systemCategory` is not part of the documented response.
      items: items.map(({ systemCategory: _, ...item }) =>
        item.user ? { ...item, user: withPublicAvatar(item.user, browsingLevel) } : item
      ),
      metadata: { nextCursor: nextCursorStr, nextPage },
    });
  } catch (e) {
    return handleEndpointError(res, e);
  }
}
