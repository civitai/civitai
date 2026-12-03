import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buildCandidatesQuery,
  withoutUnservable,
} from '~/server/services/auto-feature-images.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SOURCE = 1;
const TARGET = 107;
const CONTROL = 10; // servable image: stays a candidate
const CONTENT_FAILED = 11; // passes every check the query had, but the gate says not servable
const NO_GATE_ROW = 12; // an image the gate has no row for
const VIDEO = 13; // passes the candidate query, but the gate marks every video unservable
const BLOCKED_VIDEO = 14; // Scanned, but carries a block marker the query must refuse
const PHASH_TWIN = 15; // servable, but a copy of a held image's bytes (same pHash)
const HELD = 16; // the held original; not a candidate itself
const AUDIO = 18; // passes the candidate query, but the gate marks every audio unservable
const ACCEPTABLE_MINOR = 19; // only its owner can see it; the gate row here says servable

let db: PGlite;

// "KnightsImageGate" is a view over many tables; here it is a table holding its answers, so the
// test is about what the candidate query reads from it.
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE DOMAIN "ImageIngestionStatus" AS TEXT;
    CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3), "bannedAt" timestamp(3));
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, "nsfwLevel" int NOT NULL, ingestion text NOT NULL,
      poi boolean NOT NULL, minor boolean NOT NULL, "needsReview" text, type text NOT NULL,
      "blockedFor" text, "pHash" bigint, "acceptableMinor" boolean NOT NULL DEFAULT false
    );
    -- The other tables heldPHashTwinSql reads; empty here.
    CREATE TABLE "BlockedImage" (hash bigint PRIMARY KEY, reason text NOT NULL);
    CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, images jsonb NOT NULL DEFAULT '[]', details jsonb);
    CREATE TABLE "ScanLabelItem" (id int PRIMARY KEY, "imageId" int NOT NULL, "voidReason" text);
    CREATE TABLE "ScanLabelFlag" ("itemId" int NOT NULL, snapshot jsonb);
    CREATE TABLE "ScanLabelVote" ("itemId" int NOT NULL, reason text);
    CREATE TABLE "CollectionItem" (
      id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int, status text NOT NULL,
      "createdAt" timestamp(3) NOT NULL, "reviewedAt" timestamp(3)
    );
    CREATE TABLE "ImageReaction" (id serial PRIMARY KEY, "imageId" int NOT NULL, "createdAt" timestamp(3) NOT NULL);
    CREATE TABLE "KnightsImageGate" ("imageId" int PRIMARY KEY, servable boolean NOT NULL);
    INSERT INTO "User" (id) VALUES (1);
    INSERT INTO "Image" (id, "userId", "nsfwLevel", ingestion, poi, minor, type) VALUES
      (${CONTROL}, 1, 1, 'Scanned', false, false, 'image'),
      (${CONTENT_FAILED}, 1, 1, 'Scanned', false, false, 'image'),
      (${NO_GATE_ROW}, 1, 1, 'Scanned', false, false, 'image'),
      (${VIDEO}, 1, 1, 'Scanned', false, false, 'video'),
      (${AUDIO}, 1, 1, 'Scanned', false, false, 'audio');
    INSERT INTO "Image" (id, "userId", "nsfwLevel", ingestion, poi, minor, type, "blockedFor") VALUES
      (${BLOCKED_VIDEO}, 1, 1, 'Scanned', false, false, 'video', 'TOS');
    INSERT INTO "Image" (id, "userId", "nsfwLevel", ingestion, poi, minor, type, "pHash", "needsReview") VALUES
      (${PHASH_TWIN}, 1, 1, 'Scanned', false, false, 'image', 77, NULL),
      (${HELD}, 1, 1, 'Scanned', false, false, 'image', 77, 'csam');
    INSERT INTO "Image" (id, "userId", "nsfwLevel", ingestion, poi, minor, type, "acceptableMinor") VALUES
      (${ACCEPTABLE_MINOR}, 1, 1, 'Scanned', false, false, 'image', true);
    INSERT INTO "KnightsImageGate" VALUES (${CONTROL}, true), (${CONTENT_FAILED}, false), (${VIDEO}, false),
      (${AUDIO}, false), (${PHASH_TWIN}, true), (${ACCEPTABLE_MINOR}, true);
    INSERT INTO "CollectionItem" ("collectionId", "imageId", status, "createdAt")
      SELECT ${SOURCE}, id, 'ACCEPTED', now() - interval '1 hour'
      FROM unnest(ARRAY[${CONTROL}, ${CONTENT_FAILED}, ${NO_GATE_ROW}, ${VIDEO}, ${BLOCKED_VIDEO}, ${PHASH_TWIN}, ${AUDIO}, ${ACCEPTABLE_MINOR}]) AS id;
  `);
});

afterAll(async () => {
  await db?.close();
});

describe('auto-feature candidates and the shared image gate', () => {
  it('drops every candidate the gate does not mark servable, videos included, and copies of held images', async () => {
    const q = buildCandidatesQuery({
      collectionIds: [SOURCE],
      targetCollectionId: TARGET,
      windowDays: 7,
    }) as Prisma.Sql;
    const run = async (sql: Prisma.Sql) =>
      (await db.query<{ imageId: number }>(sql.text, sql.values as unknown[])).rows;
    const rows = (await db.query<{ imageId: number; type: string }>(q.text, q.values as unknown[]))
      .rows;
    const kept = await withoutUnservable(rows, run);
    expect(rows.map((r) => r.imageId)).toEqual(expect.arrayContaining([VIDEO, AUDIO]));
    expect(kept.map((r) => r.imageId)).toEqual([CONTROL]);
  });

  it('reads every batch, not only the first', async () => {
    const LATER_BATCH = 1000;
    await db.exec(`INSERT INTO "KnightsImageGate" VALUES (${LATER_BATCH}, true)`);
    const rows = [CONTROL, ...Array.from({ length: 250 }, (_, i) => 500 + i), LATER_BATCH].map(
      (imageId) => ({ imageId, type: 'image' })
    );
    const run = async (sql: Prisma.Sql) =>
      (await db.query<{ imageId: number }>(sql.text, sql.values as unknown[])).rows;
    const kept = await withoutUnservable(rows, run);
    expect(kept.map((r) => r.imageId)).toEqual([CONTROL, LATER_BATCH]);
  });

  // Ruled for civitai/civitai#11125: the candidate query itself refuses a block marker, so a change to
  // the gate view cannot alone let a blocked candidate through.
  it('refuses a Scanned video with a block marker; an unblocked video stays (the control)', async () => {
    const q = buildCandidatesQuery({
      collectionIds: [SOURCE],
      targetCollectionId: TARGET,
      windowDays: 7,
    }) as Prisma.Sql;
    const ids = (await db.query<{ imageId: number }>(q.text, q.values as unknown[])).rows.map(
      (r) => r.imageId
    );
    expect(ids).toContain(VIDEO);
    expect(ids).not.toContain(BLOCKED_VIDEO);
  });

  // The gate already drops these, so nothing featured changes; the query refuses what the gate
  // refuses, as it does for \`minor\`. The gate row above says servable so this test sees the query alone.
  it('refuses an image only its owner can see; an otherwise identical image stays (the control)', async () => {
    const q = buildCandidatesQuery({
      collectionIds: [SOURCE],
      targetCollectionId: TARGET,
      windowDays: 7,
    }) as Prisma.Sql;
    const ids = (await db.query<{ imageId: number }>(q.text, q.values as unknown[])).rows.map(
      (r) => r.imageId
    );
    expect(ids).toContain(CONTROL);
    expect(ids).not.toContain(ACCEPTABLE_MINOR);
  });
});
