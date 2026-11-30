import { SONGS_SEARCH_INDEX } from '~/server/common/constants';
import { searchClient, withMeili } from '~/server/meilisearch/client';
import type { SearchSongsInput } from '~/server/schema/song-search.schema';
import { ownerViewerId } from '~/server/auth/full-user-credential';
import { getImageIdsVisibleToViewer } from '~/server/services/image-visibility.service';
import { Flags } from '~/shared/utils/flags';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { decreaseDate } from '~/utils/date-helpers';

/** The image feed's period bound (`date_trunc('day', now()) - interval '1 <period>'`). */
function periodStart(period: Exclude<MetricTimeframe, 'AllTime'>) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return decreaseDate(today, 1, period.toLowerCase() as 'day' | 'week' | 'month' | 'year');
}

const SORTS: Record<SearchSongsInput['sort'], string[]> = {
  newest: ['sortAtUnix:desc'],
  mostPlayed: ['playCount:desc', 'sortAtUnix:desc'],
  mostLiked: ['likeCount:desc', 'sortAtUnix:desc'],
};

/**
 * Song ids matching a text search, in rank order. Per viewer: without the `music` flag (and not a
 * moderator) only the viewer's own songs, and nothing signed out. Ids only, narrowed to the songs
 * the viewer may open; the client reads them through the image feed, as Rising does, which also
 * applies the viewer's level, hidden users and hidden tags.
 */
export async function searchSongs({
  input,
  features,
  user,
  ownerView,
  servableLevels,
}: {
  input: SearchSongsInput;
  features: { music?: boolean };
  user?: { id: number; isModerator?: boolean | null };
  ownerView: boolean;
  /** `requestServableLevels(ctx)`: the levels this request's domain may serve. */
  servableLevels: number;
}): Promise<{ ids: number[]; nextCursor?: number }> {
  const isModerator = !!user?.isModerator;
  const ownerId = ownerViewerId(user?.id, ownerView);
  const music = !!features.music || isModerator;
  if (!music && !ownerId) return { ids: [] };
  if (!searchClient) return { ids: [] };
  const client = searchClient;

  const levels = Flags.instanceToArray(
    (input.browsingLevel ?? 0) & servableLevels || servableLevels
  );
  const offset = input.cursor ?? 0;
  const filter = [
    `nsfwLevel IN [${levels.join(',')}]`,
    ...(input.tagIds?.length ? [`tagIds IN [${input.tagIds.join(',')}]`] : []),
    ...(input.period !== MetricTimeframe.AllTime
      ? [`sortAtUnix >= ${periodStart(input.period).getTime()}`]
      : []),
    ...(music ? [] : [`userId = ${ownerId}`]),
  ];
  const result = await withMeili('search', () =>
    client.index(SONGS_SEARCH_INDEX).search<{ id: number }>(input.query, {
      offset,
      limit: input.limit + 1,
      filter,
      sort: SORTS[input.sort],
      attributesToRetrieve: ['id'],
    })
  );
  const hits = result.hits.map((hit) => hit.id);
  const page = hits.slice(0, input.limit);
  const nextCursor = hits.length > input.limit ? offset + input.limit : undefined;
  if (!page.length) return { ids: [], nextCursor };

  // A stale document never outlives the song's own visibility.
  const visible = await getImageIdsVisibleToViewer({ ids: page, userId: ownerId, isModerator });
  return {
    ids: page.filter((id) => visible.has(id)),
    nextCursor,
  };
}
