import { csamReportListingSql } from '../../../../packages/civitai-shared/src/csam-report-listing-harness';
import { describe, expect, test } from 'vitest';
import { getSongDocs } from '@/vector-sync/songs/source';
import { contentRoute, OUTBOX_TOPIC, selectDomains } from '@/vector-sync/content/consumer';

const SCHEMA = `
  CREATE EXTENSION citext;
  CREATE TABLE "User" (id int PRIMARY KEY, username text, "bannedAt" timestamp,
    "deletedAt" timestamp);
  CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, details jsonb NOT NULL
    DEFAULT '{}', images jsonb NOT NULL DEFAULT '[]');
${csamReportListingSql()}
  CREATE TABLE "Post" (id int PRIMARY KEY, "publishedAt" timestamp, availability text
    DEFAULT 'Public');
  CREATE TABLE "Image" (id int PRIMARY KEY, type text DEFAULT 'audio', metadata jsonb,
    "postId" int, "userId" int DEFAULT 7, "nsfwLevel" int DEFAULT 1,
    "sortAt" timestamp DEFAULT '2026-11-01', ingestion text DEFAULT 'Scanned',
    "tosViolation" boolean DEFAULT false, "blockedFor" text, "needsReview" text,
    minor boolean DEFAULT false, "acceptableMinor" boolean DEFAULT false, poi boolean DEFAULT false);
  CREATE TABLE "Track" ("imageId" int PRIMARY KEY, genre text);
  CREATE TABLE "TrackLyrics" ("imageId" int PRIMARY KEY, text text);
  CREATE TABLE "EntityModeration" ("entityType" text, "entityId" int, status text,
    blocked boolean);
  CREATE TABLE "Tag" (id int PRIMARY KEY, name citext, type text DEFAULT 'UserGenerated',
    "nsfwLevel" int DEFAULT 1, "adminOnly" boolean DEFAULT false,
    unlisted boolean DEFAULT false, "isCategory" boolean DEFAULT false);
  CREATE TABLE "TagsOnImageDetails" ("imageId" int, "tagId" int, source text DEFAULT 'User',
    automated boolean DEFAULT false, disabled boolean DEFAULT false);
  INSERT INTO "User" (id, username, "bannedAt", "deletedAt") VALUES (7, 'someone', NULL, NULL),
    (8, 'banned', '2026-01-01', NULL), (9, 'deleted', NULL, '2026-01-01');
  INSERT INTO "Post" (id, "publishedAt", availability) VALUES (1, '2026-11-01', 'Public'),
    (2, NULL, 'Public'), (3, '2026-11-01', 'Private');
`;

type Pg = Parameters<typeof getSongDocs>[0];

async function withDb(seed: string, run: (pg: Pg) => Promise<void>) {
  const { PGlite } = await import('@electric-sql/pglite');
  // event-engine's node10 resolution can't see pglite's exports map, so the subpath is untyped.
  const citextPath = '@electric-sql/pglite/contrib/citext';
  const { citext } = (await import(citextPath)) as {
    citext: import('@electric-sql/pglite').Extension;
  };
  // Tag.name is citext in prod; node-pg-style clients return a citext[] unparsed.
  const pg = new PGlite({ extensions: { citext } });
  await pg.exec(SCHEMA + seed);
  try {
    await run(pg as unknown as Pg);
  } finally {
    await pg.close();
  }
}

// Pins SONG_ELIGIBLE_SQL and the clean lyrics rule getSongLyrics reads.
describe('song documents, against the real query', () => {
  test('carry title, creator, genre, owner tags and clean lyrics, in that order', async () => {
    await withDb(
      `
      INSERT INTO "Image" (id, metadata, "postId", "nsfwLevel") VALUES
        (1, '{"title": "Night  Drive"}', 1, 2);
      INSERT INTO "Track" VALUES (1, 'Synthwave');
      INSERT INTO "TrackLyrics" VALUES (1, 'Neon on the
        highway');
      INSERT INTO "EntityModeration" VALUES ('TrackLyrics', 1, 'Succeeded', false);
      INSERT INTO "Tag" (id, name) VALUES (10, 'synthwave'), (11, 'retro');
      INSERT INTO "Tag" (id, name, type) VALUES (12, 'scanner label', 'Moderation');
      INSERT INTO "TagsOnImageDetails" ("imageId", "tagId") VALUES (1, 10), (1, 11), (1, 12);
      `,
      async (pg) => {
        const docs = await getSongDocs(pg, [1]);
        expect(docs.get(1)).toMatchObject({
          title_normalized: 'night drive',
          title: 'Night  Drive',
          genre: 'Synthwave',
          tagIds: [10, 11, 12],
          nsfwLevel: 2,
          sortAt: '2026-11-01T00:00:00.000Z',
          userId: 7,
          username: 'someone',
          postId: 1,
        });
        expect(docs.get(1)?.search_text).toBe(
          'Title: Night Drive\nCreator: someone\nGenre: Synthwave\nTags: retro\nLyrics: Neon on the highway'
        );
      }
    );
  }, 60_000);

  test('lyrics without their own clean verdict stay out; the song stays in', async () => {
    await withDb(
      `
      INSERT INTO "Image" (id, metadata, "postId") VALUES
        (1, '{"title": "Unreviewed"}', 1), (2, '{"title": "Blocked words"}', 1);
      INSERT INTO "TrackLyrics" VALUES (1, 'secret one'), (2, 'secret two');
      INSERT INTO "EntityModeration" VALUES ('TrackLyrics', 1, 'Pending', NULL),
        ('TrackLyrics', 2, 'Succeeded', true);
      `,
      async (pg) => {
        const docs = await getSongDocs(pg, [1, 2]);
        expect([...docs.keys()].sort()).toEqual([1, 2]);
        for (const doc of docs.values()) expect(doc.search_text).not.toContain('secret');
      }
    );
  }, 60_000);

  test('only scanned, rated, published, public songs by an active owner get a point', async () => {
    await withDb(
      `
      INSERT INTO "Image" (id, type, "postId", "userId", "nsfwLevel", ingestion, "blockedFor",
        "needsReview") VALUES
        (1, 'audio', 1, 7, 1, 'Scanned', NULL, NULL),
        (2, 'image', 1, 7, 1, 'Scanned', NULL, NULL),
        (3, 'audio', 2, 7, 1, 'Scanned', NULL, NULL),
        (4, 'audio', 3, 7, 1, 'Scanned', NULL, NULL),
        (5, 'audio', 1, 8, 1, 'Scanned', NULL, NULL),
        (6, 'audio', 1, 7, 0, 'Scanned', NULL, NULL),
        (7, 'audio', 1, 7, 1, 'Pending', NULL, NULL),
        (8, 'audio', 1, 7, 1, 'Scanned', 'moderated', NULL),
        (9, 'audio', 1, 7, 1, 'Scanned', NULL, 'csam'),
        (10, 'audio', NULL, 7, 1, 'Scanned', NULL, NULL),
        (11, 'audio', 1, 9, 1, 'Scanned', NULL, NULL),
        (12, 'audio', 1, 7, 1, 'Scanned', NULL, NULL);
      -- Clean on every column but listed on a CsamReport: only the CSAM-flag rule excludes it.
      INSERT INTO "CsamReport" ("userId", images) VALUES (7, '[{"id": 12}]');
      `,
      async (pg) => {
        const docs = await getSongDocs(pg, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        expect([...docs.keys()]).toEqual([1]);
      }
    );
  }, 60_000);
});

describe('song change signals', () => {
  test("the site's search.update rows for songs reach the song domain, and nothing else does", () => {
    const route = contentRoute(selectDomains(['song']));
    const outbox = (entityType: string) => ({
      op: 'c',
      after: { event: 'search.update', entityType, entityId: '9' },
    });
    expect(route(OUTBOX_TOPIC, outbox('Song'))).toEqual([['song', { id: 9 }]]);
    expect(route(OUTBOX_TOPIC, outbox('Comic'))).toEqual([]);
    expect(route('postgres.Image', { op: 'u', after: { id: 9, type: 'audio' } })).toEqual([]);
  });
});
