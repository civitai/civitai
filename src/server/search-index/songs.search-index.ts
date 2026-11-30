import { Prisma } from '@prisma/client';
import { SONGS_SEARCH_INDEX } from '~/server/common/constants';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbRead } from '~/server/db/client';
import { updateDocs } from '~/server/meilisearch/client';
import { getOrCreateIndex, onSearchIndexDocumentsCleanup } from '~/server/meilisearch/util';
import {
  createSearchIndexUpdateProcessor,
  type SearchIndexContext,
  type SearchIndexPullBatch,
} from '~/server/search-index/base.search-index';
import { getImageMetricsObject } from '~/server/services/image.service';
import { imageVisibilityConditions } from '~/server/services/image-visibility.service';
import type { RawQueryClient } from '~/server/services/profile-picture.sql';
import { readSongTags } from '~/server/services/tagsOnSong.service';
import { songLyricsCleanSql } from '~/server/services/track-lyrics.service';

const READ_BATCH_SIZE = 1000;
const MEILISEARCH_DOCUMENT_BATCH_SIZE = 1000;
const INDEX_ID = SONGS_SEARCH_INDEX;

// Order is weight: a title match ranks above a creator match, which ranks above a genre match.
export const songsSearchableAttributes = ['title', 'user.username', 'genre'];
export const songsFilterableAttributes = [
  'id',
  'userId',
  'tagIds',
  'genre',
  'nsfwLevel',
  'sortAtUnix',
  'duration',
];
export const songsSortableAttributes = ['id', 'sortAtUnix', 'playCount', 'likeCount'];
const rankingRules = ['sort', 'words', 'typo', 'proximity', 'attribute', 'exactness'];

const onIndexSetup = async ({ indexName }: { indexName: string }) => {
  const index = await getOrCreateIndex(indexName, { primaryKey: 'id' });
  if (!index) return;
  const settings = await index.getSettings();
  const same = (a: readonly string[] | undefined, b: readonly string[]) =>
    JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...b].sort());
  if (JSON.stringify(settings.searchableAttributes) !== JSON.stringify(songsSearchableAttributes))
    await index.updateSearchableAttributes(songsSearchableAttributes);
  if (!same(settings.sortableAttributes, songsSortableAttributes))
    await index.updateSortableAttributes(songsSortableAttributes);
  if (JSON.stringify(settings.rankingRules) !== JSON.stringify(rankingRules))
    await index.updateRankingRules(rankingRules);
  if (!same(settings.filterableAttributes as string[] | undefined, songsFilterableAttributes))
    await index.updateFilterableAttributes(songsFilterableAttributes);
};

/**
 * Which songs the index holds, as SQL over `"Image" i` LEFT JOINed to `"Post" p`: a scanned song on
 * a published post that a signed-out `music` viewer may open by id (`imageVisibilityConditions`,
 * the rule Rising and the song readers use), whose owner is neither banned nor deleted. Who may
 * search songs at all is decided per viewer at query time (`searchSongs`), not here.
 */
export const songSearchEligibleWhere = [
  Prisma.sql`i."type" = 'audio'::"MediaType"`,
  Prisma.sql`i."ingestion" = 'Scanned'::"ImageIngestionStatus"`,
  Prisma.sql`i."postId" IS NOT NULL`,
  ...imageVisibilityConditions({}),
  Prisma.sql`EXISTS (
    SELECT 1 FROM "User" u
    WHERE u.id = i."userId" AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL
  )`,
];

type SongRow = {
  id: number;
  userId: number;
  username: string | null;
  title: string | null;
  genre: string | null;
  genreTagId: number | null;
  lyrics: string | null;
  lyricsLanguage: string | null;
  lyricsSource: string | null;
  coverImageId: number | null;
  duration: number | null;
  allowRemix: boolean;
  nsfwLevel: number;
  sortAt: Date;
  publishedAt: Date | null;
};

/** The eligible songs that also match every one of `filters`. */
async function pullSongs(db: RawQueryClient, filters: Prisma.Sql[]) {
  const where = [...songSearchEligibleWhere, ...filters];
  return db.$queryRaw<SongRow[]>`
    SELECT
      i.id,
      i."userId",
      u.username,
      NULLIF(btrim(i.metadata->>'title'), '') AS title,
      tr.genre,
      (SELECT t.id FROM "Tag" t WHERE t.name = lower(tr.genre) LIMIT 1) AS "genreTagId",
      CASE WHEN ${songLyricsCleanSql('i')} THEN tl.text END AS lyrics,
      CASE WHEN ${songLyricsCleanSql('i')} THEN tl.language END AS "lyricsLanguage",
      CASE WHEN ${songLyricsCleanSql('i')} THEN tl.source::text END AS "lyricsSource",
      tr."coverImageId",
      CASE WHEN jsonb_typeof(i.metadata->'duration') = 'number'
        THEN (i.metadata->>'duration')::float END AS duration,
      COALESCE(i.metadata->'allowRemix', 'true'::jsonb) <> 'false'::jsonb AS "allowRemix",
      i."nsfwLevel",
      i."sortAt",
      p."publishedAt"
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    LEFT JOIN "User" u ON u.id = i."userId"
    LEFT JOIN "Track" tr ON tr."imageId" = i.id
    LEFT JOIN "TrackLyrics" tl ON tl."imageId" = i.id
    WHERE ${Prisma.join(where, ' AND ')}
  `;
}

async function transformData(songs: SongRow[]) {
  if (!songs.length) return [];
  const ids = songs.map((s) => s.id);
  const [tags, metrics] = await Promise.all([
    readSongTags(ids, dbRead),
    getImageMetricsObject(ids.map((id) => ({ id }))),
  ]);
  return songs.map(({ username, genreTagId, sortAt, publishedAt, ...song }) => {
    const songTags = tags.get(song.id) ?? [];
    const metric = metrics[song.id];
    return {
      ...song,
      user: { id: song.userId, username },
      tags: songTags.map((t) => t.name),
      tagIds: [...(genreTagId ? [genreTagId] : []), ...songTags.map((t) => t.id)],
      sortAt,
      sortAtUnix: new Date(sortAt).getTime(),
      publishedAt,
      // All-time totals, the same read the song cards use.
      playCount: metric?.play ?? 0,
      likeCount: metric?.reactionLike ?? 0,
      commentCount: metric?.comment ?? 0,
    };
  });
}

export type SongSearchIndexRecord = Awaited<ReturnType<typeof transformData>>[number];

/** Index records for those of `ids` that are still eligible, in no particular order. */
export async function getSongSearchRecords(db: RawQueryClient, ids: number[]) {
  if (!ids.length) return [];
  return transformData(await pullSongs(db, [Prisma.sql`i.id IN (${Prisma.join(ids)})`]));
}

type PulledSongs = { songs: SongRow[]; disqualifiedIds: number[] };
type TransformedSongs = { records: SongSearchIndexRecord[]; disqualifiedIds: number[] };

export const pullData = async (
  { db, logger }: SearchIndexContext,
  batch: SearchIndexPullBatch
): Promise<PulledSongs | null> => {
  logger(
    'PullData :: Pulling data for batch',
    batch.type === 'new' ? `${batch.startId} - ${batch.endId}` : batch.ids.length
  );
  const songs = await pullSongs(db, [
    batch.type === 'update'
      ? Prisma.sql`i.id IN (${Prisma.join(batch.ids)})`
      : Prisma.sql`i.id >= ${batch.startId} AND i.id <= ${batch.endId}`,
  ]);
  const matched = new Set(songs.map((s) => s.id));
  // Every update re-runs eligibility: a queued song that no longer qualifies leaves the index.
  const disqualifiedIds = batch.type === 'update' ? batch.ids.filter((id) => !matched.has(id)) : [];
  if (!songs.length && !disqualifiedIds.length) return null;
  return { songs, disqualifiedIds };
};

const pushData = async (
  { indexName }: SearchIndexContext,
  { records, disqualifiedIds }: TransformedSongs
) => {
  await updateDocs({
    indexName,
    documents: records as any[],
    batchSize: MEILISEARCH_DOCUMENT_BATCH_SIZE,
  });
  if (disqualifiedIds.length)
    await onSearchIndexDocumentsCleanup({ indexName, ids: disqualifiedIds });
};

export const songsSearchIndex = createSearchIndexUpdateProcessor({
  indexName: INDEX_ID,
  setup: onIndexSetup,
  prepareBatches: async ({ db, logger }, lastUpdatedAt) => {
    const data = await db.$queryRaw<{ startId: number; endId: number }[]>`
      SELECT MIN(i.id) AS "startId", MAX(i.id) AS "endId" FROM "Image" i
      WHERE i."type" = 'audio'::"MediaType"
      ${lastUpdatedAt ? Prisma.sql`AND i."createdAt" >= ${lastUpdatedAt}` : Prisma.empty}
    `;
    const { startId, endId } = data[0];
    logger(
      `PrepareBatches :: Prepared batch: ${startId} - ${endId} ... Last updated: ${lastUpdatedAt}`
    );
    return { batchSize: READ_BATCH_SIZE, startId, endId };
  },
  pullData,
  transformData: async ({ songs, disqualifiedIds }: PulledSongs): Promise<TransformedSongs> => ({
    records: await transformData(songs),
    disqualifiedIds,
  }),
  pushData,
  getHandledIds: ({ records, disqualifiedIds }: TransformedSongs) => [
    ...records.map((r) => r.id),
    ...disqualifiedIds,
  ],
});

/**
 * Queues every song for an update: plays and likes, a ban, or a hold that changes no song row
 * still reach the index within the next sync, and a song that stopped qualifying leaves it.
 */
export async function queueAllSongsForRefresh(db: RawQueryClient) {
  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Image" WHERE "type" = 'audio'::"MediaType"
  `;
  if (rows.length)
    await songsSearchIndex.queueUpdate(
      rows.map(({ id }) => ({ id, action: SearchIndexUpdateQueueAction.Update })),
      { reason: 'refresh' }
    );
  return rows.length;
}
