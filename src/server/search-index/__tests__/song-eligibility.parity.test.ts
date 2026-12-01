import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * The songs index holds exactly the songs the site serves a signed-out `music` viewer by id
 * (`getImageIdsVisibleToViewer`, the rule Rising and the song readers apply), less those of banned
 * or deleted owners. Both rules run against one in-process Postgres seeded with a song per clause.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const queued = vi.hoisted(() => [] as { key: string; ids: number[] }[]);
const queueDown = vi.hoisted(() => ({ value: false }));
vi.mock('~/server/redis/queues', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  addToQueue: async (key: string, ids: number[]) => {
    if (queueDown.value) throw new Error('queue down');
    queued.push({ key, ids: [...ids] });
    return true;
  },
}));

const meili = vi.hoisted(() => ({ cleanup: [] as unknown[] }));
vi.mock('~/server/meilisearch/util', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  onSearchIndexDocumentsCleanup: async (args: { indexName: string; ids: number[] }) => {
    meili.cleanup.push({ indexName: args.indexName, ids: args.ids });
  },
}));
vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  updateDocs: async () => undefined,
}));

import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import {
  queueSongSearchForImages,
  queueSongSearchUpdate,
} from '~/server/search-index/songs-search-queue';
import { songSearchEligibleWhere } from '~/server/search-index/song-index-eligibility';
import { prepareSongBatches, pullData, pushData } from '~/server/search-index/songs.search-index';
import { CLEANUP_INDEXES } from '~/server/meilisearch/cleanup';
import { getImageIdsVisibleToViewer } from '~/server/services/image-visibility.service';

const OWNER = 10;
const BANNED = 11;
const DELETED = 12;

const SCHEMA = `
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
  CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
  CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
  CREATE TABLE "ServiceDealReviewImage" ("reviewId" int NOT NULL, "imageId" int NOT NULL);
  CREATE TABLE "User" (id int PRIMARY KEY, "bannedAt" timestamp, "deletedAt" timestamp);
  CREATE TABLE "Image" (
    id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, "nsfwLevel" int DEFAULT 1,
    type "MediaType" NOT NULL DEFAULT 'audio', minor boolean DEFAULT false,
    "needsReview" text, "blockedFor" text, ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
    "nsfwLevelLocked" boolean DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}', "scanJobs" jsonb,
    "acceptableMinor" boolean NOT NULL DEFAULT false, "modelRestricted" boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "Post" (
    id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp,
    availability "Availability" DEFAULT 'Public', "collectionId" int
  );
  CREATE TABLE "Article" (
    id int PRIMARY KEY, "coverId" int, status text, "publishedAt" timestamp, ingestion text,
    "bannerId" int, availability "Availability" DEFAULT 'Public', "userId" int
  );
  CREATE TABLE "CollectionContributor" (
    "collectionId" int, "userId" int, permissions "CollectionContributorPermission"[]
  );
  CREATE TABLE "Bounty" (id int PRIMARY KEY, "userId" int, availability "Availability" DEFAULT 'Public');
  CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
  CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
  CREATE TABLE "Collection" (id int PRIMARY KEY, "userId" int NOT NULL);
  CREATE TABLE "CollectionItem" (
    id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int, "addedById" int,
    status text NOT NULL
  );
  ${serverCopyTablesSql};
  ${postModelTablesSql};
  ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS url text;
  ALTER TABLE "Image" ADD COLUMN "sortAt" timestamp NOT NULL DEFAULT now();
  ALTER TABLE "Image" ADD COLUMN "createdAt" timestamp NOT NULL DEFAULT now();
  ALTER TABLE "User" ADD COLUMN username text;
  CREATE TABLE "Tag" (id int PRIMARY KEY, name text NOT NULL);
  CREATE TABLE "Track" ("imageId" int PRIMARY KEY, "coverImageId" int, genre text);
  CREATE TABLE "TrackLyrics" (
    "imageId" int PRIMARY KEY, text text NOT NULL, lines jsonb NOT NULL DEFAULT '[]',
    source text NOT NULL DEFAULT 'user', language text
  );
  CREATE TABLE "EntityModeration" (
    "entityType" text NOT NULL, "entityId" int NOT NULL, status text NOT NULL, blocked boolean
  );
`;

/** Posts: 1 published, 2 draft, 3 scheduled, 4 private, 5 banned owner's, 6 deleted owner's. */
const POSTS = `
  INSERT INTO "User" (id, "bannedAt", "deletedAt") VALUES
    (${OWNER}, NULL, NULL), (${BANNED}, now(), NULL), (${DELETED}, NULL, now());
  INSERT INTO "Post" (id, "userId", "publishedAt", availability) VALUES
    (1, ${OWNER}, now() - interval '1 day', 'Public'),
    (2, ${OWNER}, NULL, 'Public'),
    (3, ${OWNER}, now() + interval '1 day', 'Public'),
    (4, ${OWNER}, now() - interval '1 day', 'Private'),
    (5, ${BANNED}, now() - interval '1 day', 'Public'),
    (6, ${DELETED}, now() - interval '1 day', 'Public');
`;

type Song = {
  id: number;
  name: string;
  /** In the index. */
  indexed: boolean;
  /** Served by id to a signed-out music viewer; defaults to `indexed`. */
  served?: boolean;
  /** Columns of the Image row, as `col = value` pairs over a published, clean song. */
  set?: string;
};

const SONGS: Song[] = [
  { id: 1, name: 'a published, scanned song', indexed: true },
  { id: 2, name: 'an image, not a song', indexed: false, set: `type = 'image'` },
  { id: 3, name: 'not yet scanned', indexed: false, set: `ingestion = 'Pending'` },
  { id: 4, name: 'held for review', indexed: false, set: `"needsReview" = 'csam'` },
  { id: 5, name: 'blocked', indexed: false, set: `"blockedFor" = 'tos'` },
  { id: 6, name: 'rated Blocked', indexed: false, set: `"nsfwLevel" = ${NsfwLevel.Blocked}` },
  { id: 7, name: 'not yet rated', indexed: false, set: `"nsfwLevel" = 0` },
  { id: 8, name: 'on a draft post', indexed: false, set: `"postId" = 2` },
  { id: 9, name: 'on a scheduled post', indexed: false, set: `"postId" = 3` },
  { id: 10, name: 'on a private post', indexed: false, set: `"postId" = 4` },
  { id: 11, name: 'with no post', indexed: false, set: `"postId" = NULL` },
  { id: 12, name: 'a mature song', indexed: true, set: `"nsfwLevel" = ${NsfwLevel.X}` },
  // Intended: the by-id rule leaves owner bans to the feed's own user filters.
  {
    id: 13,
    name: "a banned owner's song",
    indexed: false,
    served: true,
    set: `"userId" = ${BANNED}, "postId" = 5`,
  },
  {
    id: 14,
    name: "a deleted owner's song",
    indexed: false,
    served: true,
    set: `"userId" = ${DELETED}, "postId" = 6`,
  },
  { id: 15, name: 'lyrics with a pending verdict', indexed: true },
  { id: 16, name: 'lyrics with no verdict', indexed: true },
];

/** Song 1's lyrics are clean; the other lyric-bearing songs have none to show. */
const LYRICS = `
  INSERT INTO "TrackLyrics" ("imageId", text) VALUES
    (1, 'driving at night'), (12, 'blocked words'), (15, 'pending words'), (16, 'unscanned words');
  INSERT INTO "EntityModeration" VALUES
    ('TrackLyrics', 1, 'Succeeded', false),
    ('TrackLyrics', 12, 'Succeeded', true),
    ('TrackLyrics', 15, 'Pending', false);
`;

let pg: PGlite;
let indexed: Set<number>;
let served: Set<number>;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(SCHEMA);
  await pg.exec(POSTS);
  for (const song of SONGS) {
    await pg.exec(
      `INSERT INTO "Image" (id, "userId", "postId") VALUES (${song.id}, ${OWNER}, 1);` +
        (song.set ? `UPDATE "Image" SET ${song.set} WHERE id = ${song.id};` : '')
    );
  }
  await pg.exec(LYRICS);
  const raw = pgliteRaw(pg);
  const run = ((s: TemplateStringsArray, ...v: unknown[]) => raw.queryRaw(s, ...v)) as never;
  dbMock.dbRead.$queryRaw.mockImplementation(run);
  dbMock.dbWrite.$queryRaw.mockImplementation(run);

  const rows = await raw.queryRaw`
    SELECT i.id FROM "Image" i LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE ${Prisma.join(songSearchEligibleWhere, ' AND ')}
  `;
  indexed = new Set((rows as { id: number }[]).map((r) => r.id));
  const ids = SONGS.map((s) => s.id);
  const songIds = new Set(
    ((await raw.queryRaw`SELECT id FROM "Image" WHERE type = 'audio'`) as { id: number }[]).map(
      (r) => r.id
    )
  );
  served = new Set(
    [...(await getImageIdsVisibleToViewer({ ids }))].filter((id) => songIds.has(id))
  );
});

afterAll(() => pg.close());

type IdRow = { id: number };
const idsOf = (rows: unknown) => (rows as IdRow[]).map((r) => r.id);

describe('songs index eligibility', () => {
  it.each(SONGS)('$name: indexed = $indexed', (song) => {
    expect(indexed.has(song.id)).toBe(song.indexed);
  });

  it.each(SONGS)('$name: matches what the site serves by id', (song) => {
    expect(served.has(song.id)).toBe(song.served ?? song.indexed);
  });

  it('holds no song the site would not serve', () => {
    expect([...indexed].filter((id) => !served.has(id))).toEqual([]);
  });
});

describe('songs index sync', () => {
  const ctx = { db: dbMock.dbRead, logger: () => undefined } as never;

  it('an update drops a queued song that no longer qualifies', async () => {
    const pulled = await pullData(ctx, { type: 'update', ids: [1, 4, 8] });
    expect(pulled?.songs.map((s) => s.id)).toEqual([1]);
    expect(pulled?.disqualifiedIds.sort()).toEqual([4, 8]);
  });

  it('lyrics are indexed only under their own clean verdict', async () => {
    const pulled = await pullData(ctx, { type: 'update', ids: [1, 12, 15, 16] });
    const lyrics = Object.fromEntries(pulled!.songs.map((s) => [s.id, s.lyrics]));
    expect(lyrics).toEqual({ 1: 'driving at night', 12: null, 15: null, 16: null });
  });

  it("the nightly cleanup keeps exactly the index's songs, and drops a deleted one", async () => {
    const songs = CLEANUP_INDEXES.find((c) => c.key === 'songs')!;
    const ids = [...SONGS.map((s) => s.id), 999];
    const rows = await pgliteRaw(pg).queryRaw`
      SELECT i.id FROM "Image" i WHERE ${songs.where(ids)}
    `;
    expect(new Set(idsOf(rows))).toEqual(indexed);
  });

  it("a failed queue write does not fail the caller's committed edit", async () => {
    queueDown.value = true;
    try {
      await expect(queueSongSearchUpdate([1])).resolves.toBeUndefined();
    } finally {
      queueDown.value = false;
    }
  });

  it('a sync lists the songs by id, with no id range to walk', async () => {
    const all = await prepareSongBatches(ctx);
    expect(all).toMatchObject({ startId: 0, endId: 0 });
    expect([...all.updateIds].sort((a, b) => a - b)).toEqual(
      SONGS.filter((s) => s.id !== 2).map((s) => s.id)
    );
    const none = await prepareSongBatches(ctx, new Date(Date.now() + 60_000));
    expect(none.updateIds).toEqual([]);
  });

  it('a song that stopped qualifying is deleted from the index', async () => {
    const ctxWithIndex = { indexName: 'songs_v1' } as never;
    await pushData(ctxWithIndex, { records: [], disqualifiedIds: [4, 8] });
    expect(meili.cleanup).toEqual([{ indexName: 'songs_v1', ids: [4, 8] }]);
  });

  it('the image search hook queues songs only, and a gone row on a delete', async () => {
    queued.length = 0;
    await queueSongSearchForImages([1, 2, 999], SearchIndexUpdateQueueAction.Update);
    expect(queued).toEqual([{ key: 'songs_v1:Update', ids: [1] }]);

    queued.length = 0;
    await queueSongSearchForImages([1, 2, 999], SearchIndexUpdateQueueAction.Delete);
    expect(queued).toEqual([
      { key: 'songs_v1:Update', ids: [1] },
      { key: 'songs_v1:Delete', ids: [999] },
    ]);
  });
});
