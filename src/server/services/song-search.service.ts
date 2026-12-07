import { SONGS_SEARCH_INDEX } from '~/server/common/constants';
import { dbRead } from '~/server/db/client';
import { searchClient, withMeili } from '~/server/meilisearch/client';
import type { SearchSongsInput } from '~/server/schema/song-search.schema';
import { ownerViewerId } from '~/server/auth/full-user-credential';
import { getImageIdsVisibleToViewer } from '~/server/services/image-visibility.service';
import { Flags } from '~/shared/utils/flags';
import { logToAxiom } from '~/server/logging/client';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { decreaseDate } from '~/utils/date-helpers';
import { semanticSearchPrelude, type QueryTracker } from '~/server/services/semantic-query-guard';
import {
  auditedTextCandidates,
  MAX_CANDIDATE_LIMIT,
  searchServiceSource,
  viewerExcludedUserIds,
  type CandidateFilter,
  type CandidateSource,
} from '~/server/services/semantic-search-client';
import type { SessionUser } from '~/types/session';
import type { PlayerSongCover } from '~/server/services/post.service';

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
  // Empty: Meilisearch's own ranking.
  relevance: [],
};

/** How many close text matches lead a relevance search, and how deep the blend pages. */
const TEXT_HEAD = 100;
const BLEND_DEPTH = 500;

const searchServiceSongs = searchServiceSource('songs');

type SongDocument = {
  id: number;
  title: string | null;
  user: { id: number; username: string | null };
  duration: number | null;
  nsfwLevel: number;
  tagIds: number[];
};
const SONG_HIT_ATTRIBUTES: (keyof SongDocument)[] = [
  'id',
  'title',
  'user',
  'duration',
  'nsfwLevel',
  'tagIds',
];

export type SongSearchHit = SongDocument & {
  poi: boolean;
  minor: boolean;
  cover?: Omit<PlayerSongCover, 'songId'>;
};

/**
 * Semantic matches for a relevance search, through the query guard every semantic search runs:
 * the containment clamp, the word verdict and the audited spelling correction. A refusal yields
 * none; the text matches still stand, as they do without the flag.
 */
async function semanticSongIds({
  input,
  user,
  servableLevels,
  isGreen,
  track,
  source,
  prelude,
  depth,
}: {
  input: SearchSongsInput;
  user?: SessionUser;
  servableLevels: number;
  isGreen: boolean;
  track?: QueryTracker;
  source: CandidateSource;
  prelude: typeof semanticSearchPrelude;
  depth: number;
}): Promise<number[]> {
  const settled = await prelude({
    index: 'songs_semantic',
    query: input.query,
    requestedLevel: input.browsingLevel,
    user,
    isGreen,
    browsingLevelCap: servableLevels,
    track,
  });
  if ('refusedBy' in settled) return [];
  const nsfwLevels = Flags.instanceToArray(settled.browsingLevel & servableLevels);
  if (!nsfwLevels.length) return [];
  const filter: CandidateFilter = {
    gate: { kind: 'level', nsfwLevels },
    excludedUserIds: viewerExcludedUserIds(settled.hidden),
    anyOf: { tagIds: input.tagIds?.length ? input.tagIds : undefined },
    range:
      input.period !== MetricTimeframe.AllTime
        ? { key: 'sortAt', gte: periodStart(input.period).toISOString() }
        : undefined,
  };
  const search = auditedTextCandidates({
    source,
    viewer: { isModerator: !!user?.isModerator },
    text: input.query,
    filter,
    audit: (correction) => settled.refusalOf(correction, 'correction'),
  });
  const ids: number[] = [];
  while (ids.length < depth) {
    const size = Math.min(MAX_CANDIDATE_LIMIT, depth - ids.length);
    const block = await search.candidates(ids.length, size);
    ids.push(...block);
    // A short block is the end of the ranking.
    if (block.length < size) break;
  }
  return ids;
}

/**
 * Song ids matching a text search, in rank order. Per viewer: without the `music` flag (and not a
 * moderator) only the viewer's own songs, and nothing signed out. Ids only, narrowed to the songs
 * the viewer may open; the client hydrates them through the image feed, as Rising does. `textOnly`
 * also returns those songs as `hits`, with their player covers, for the search bar.
 */
export async function searchSongs({
  input,
  features,
  user,
  ownerView,
  servableLevels,
  isGreen = false,
  track,
  semanticSource = searchServiceSongs,
  semanticPrelude = semanticSearchPrelude,
  textOnly = false,
  songCovers,
}: {
  input: SearchSongsInput;
  features: { music?: boolean; songSemanticSearch?: boolean };
  user?: SessionUser;
  ownerView: boolean;
  /** `requestServableLevels(ctx)`: the levels this request's domain may serve. */
  servableLevels: number;
  isGreen?: boolean;
  track?: QueryTracker;
  semanticSource?: CandidateSource;
  semanticPrelude?: typeof semanticSearchPrelude;
  textOnly?: boolean;
  /** `getSongCoversForPlayer` for this request; it throws without the `music` flag. */
  songCovers?: (ids: number[]) => Promise<PlayerSongCover[]>;
}): Promise<{ ids: number[]; nextCursor?: number; hits?: SongSearchHit[] }> {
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

  // Relevance with semantic search: close text matches (every query word) first, then semantic
  // matches, as model search does. The head comes from the songs text index, not the vectors'
  // search_text, because it also matches creator and genre with typo tolerance. Only for `music`
  // viewers; an owner-only search stays textual.
  if (
    !textOnly &&
    input.sort === 'relevance' &&
    input.query &&
    music &&
    features.songSemanticSearch
  ) {
    if (offset >= BLEND_DEPTH) return { ids: [] };
    const end = offset + input.limit + 1;
    const text = await withMeili('search', () =>
      client.index(SONGS_SEARCH_INDEX).search<{ id: number }>(input.query, {
        limit: TEXT_HEAD,
        filter,
        matchingStrategy: 'all',
        attributesToRetrieve: ['id'],
      })
    );
    const textIds = text.hits.map((hit) => hit.id);
    const semantic =
      end > textIds.length
        ? await semanticSongIds({
            input,
            user,
            servableLevels,
            isGreen,
            track,
            source: semanticSource,
            prelude: semanticPrelude,
            depth: Math.min(end, BLEND_DEPTH),
          }).catch((error: Error) => {
            // A search-service outage leaves the text matches, as the flag being off would.
            logToAxiom({ type: 'error', name: 'song-semantic-search', message: error.message });
            return [] as number[];
          })
        : [];
    const blended = [...new Set([...textIds, ...semantic])].slice(0, BLEND_DEPTH);
    return visiblePage(blended.slice(offset, end));
  }

  const result = await withMeili('search', () =>
    client.index(SONGS_SEARCH_INDEX).search<SongDocument>(input.query, {
      offset,
      limit: input.limit + 1,
      filter,
      sort: SORTS[input.sort === 'relevance' && !input.query ? 'newest' : input.sort],
      attributesToRetrieve: textOnly ? SONG_HIT_ATTRIBUTES : ['id'],
    })
  );
  const page = await visiblePage(result.hits.map((hit) => hit.id));
  if (!textOnly) return page;

  if (!page.ids.length) return { ...page, hits: [] };
  const [playerCovers, flagRows] = await Promise.all([
    features.music && songCovers ? songCovers(page.ids) : [],
    // The index carries neither flag, and its level can trail a re-rate until the next sync.
    dbRead.image.findMany({
      where: { id: { in: page.ids } },
      select: { id: true, poi: true, minor: true, nsfwLevel: true },
    }),
  ]);
  const covers = new Map(playerCovers.map(({ songId, ...cover }) => [songId, cover]));
  const flags = new Map(flagRows.map((row) => [row.id, row]));
  const documents = new Map(result.hits.map((hit) => [hit.id, hit]));
  const ids = page.ids.filter((id) => {
    const level = flags.get(id)?.nsfwLevel;
    return level !== undefined && levels.includes(level);
  });
  const hits = ids.map((id): SongSearchHit => {
    const { title, user, duration, tagIds } = documents.get(id) as SongDocument;
    return {
      id,
      title,
      user,
      duration,
      nsfwLevel: flags.get(id)?.nsfwLevel as number,
      tagIds,
      poi: !!flags.get(id)?.poi,
      minor: !!flags.get(id)?.minor,
      cover: covers.get(id),
    };
  });
  return { ...page, ids, hits };

  /** `hits` is one page plus one: the extra only says whether another page follows. */
  async function visiblePage(hits: number[]) {
    const page = hits.slice(0, input.limit);
    const nextCursor = hits.length > input.limit ? offset + input.limit : undefined;
    if (!page.length) return { ids: [], nextCursor };
    // A stale document or point never outlives the song's own visibility.
    const visible = await getImageIdsVisibleToViewer({ ids: page, userId: ownerId, isModerator });
    return { ids: page.filter((id) => visible.has(id)), nextCursor };
  }
}
