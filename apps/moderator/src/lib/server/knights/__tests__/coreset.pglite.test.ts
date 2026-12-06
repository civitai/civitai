import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../../db', () => ({
  get dbRead() {
    throw new Error('the core-set manager must read from the primary, not the replica');
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));

const {
  addCoreImage,
  getCoreItems,
  getFreshItems,
  getSpotCheckItems,
  promoteToCore,
  retireReference,
  spotCheckItem,
  updateCoreItem,
} = await import('../coreset.service');

const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../../../../packages/civitai-db-schema/prisma/migrations'
);

let db: PGlite;

async function seedImage(
  id: number,
  o: {
    level?: number;
    published?: boolean;
    ingestion?: string;
    needsReview?: string;
    availability?: string;
  } = {}
) {
  await db.query(`INSERT INTO "Post" ("id","publishedAt","availability") VALUES ($1,$2,$3)`, [
    id,
    o.published === false ? null : '2020-01-01',
    o.availability ?? 'Public',
  ]);
  await db.query(
    `INSERT INTO "Image" ("id","url","type","nsfwLevel","ingestion","needsReview","postId") VALUES ($1,$2,'image',$3,$4,$5,$1)`,
    [id, `key-${id}`, o.level ?? 4, o.ingestion ?? 'Scanned', o.needsReview ?? null]
  );
}

async function seedRef(
  imageId: number,
  o: Partial<{
    pool: string;
    source: string;
    status: string;
    answer: string;
    explanation: string | null;
    answers: number;
    failures: number;
    daysOld: number;
  }> = {}
) {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","explanation","status","answers","failures","harvestedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() - ($9::int * interval '1 day')) RETURNING "id"`,
    [
      imageId,
      o.pool ?? 'trials',
      o.answer ?? '4',
      o.source ?? 'harvested',
      o.explanation ?? null,
      o.status ?? 'active',
      o.answers ?? 0,
      o.failures ?? 0,
      o.daysOld ?? 0,
    ]
  );
  return rows[0].id;
}

const row = async (id: number) =>
  (
    await db.query<{
      source: string;
      status: string;
      answer: string;
      explanation: string | null;
      pool: string;
      answers: number;
      failures: number;
    }>(
      `SELECT "source","status","answer","explanation","pool","answers","failures" FROM "KnightsReferenceImage" WHERE "id"=$1`,
      [id]
    )
  ).rows[0];

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(`CREATE TABLE "Post" ("id" INTEGER PRIMARY KEY, "publishedAt" TIMESTAMP, "availability" TEXT NOT NULL DEFAULT 'Public');
    CREATE TABLE "Image" (
      "id" INTEGER PRIMARY KEY, "url" TEXT NOT NULL, "name" TEXT, "type" TEXT NOT NULL DEFAULT 'image',
      "nsfwLevel" INTEGER NOT NULL DEFAULT 0, "ingestion" TEXT NOT NULL DEFAULT 'Scanned',
      "blockedFor" TEXT, "needsReview" TEXT, "acceptableMinor" BOOLEAN NOT NULL DEFAULT false, "postId" INTEGER,
      "poi" BOOLEAN NOT NULL DEFAULT false,
      "minor" BOOLEAN NOT NULL DEFAULT false
    );
    ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS "tosViolation" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS "userId" INTEGER;
    ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "modelVersionId" INTEGER;
    CREATE TABLE "User" (id INTEGER PRIMARY KEY, "deletedAt" TIMESTAMP, "bannedAt" TIMESTAMP, muted BOOLEAN NOT NULL DEFAULT false);
    CREATE TABLE "Model" (id INTEGER PRIMARY KEY, status TEXT NOT NULL, availability TEXT NOT NULL, "deletedAt" TIMESTAMP);
    CREATE TABLE "ModelVersion" (id INTEGER PRIMARY KEY, "modelId" INTEGER NOT NULL, status TEXT NOT NULL, availability TEXT NOT NULL);
    CREATE TABLE "CsamReport" (id SERIAL PRIMARY KEY, "userId" INTEGER, images JSONB NOT NULL DEFAULT '[]', details JSONB);
    CREATE TABLE "ImageCdnModeratorDelete" ("imageId" INTEGER PRIMARY KEY, url TEXT NOT NULL, "csamReview" BOOLEAN NOT NULL DEFAULT true);`);
  await applyCsamReportListing((sql) => db.exec(sql));
  await db.exec(
    readFileSync(path.join(MIGRATIONS, '20261210120000_knights_v2_tables', 'migration.sql'), 'utf8')
  );
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.exec(`TRUNCATE "KnightsReferenceImage","Image","Post" RESTART IDENTITY CASCADE`);
});

describe('addCoreImage', () => {
  it('adds a published image as an active core item with its answer and why', async () => {
    await seedImage(1);

    const result = await addCoreImage({ imageId: 1, level: 8, explanation: '  Explicit act.  ' });

    expect(result).toEqual({ ok: true });
    expect(await db.query(`SELECT * FROM "KnightsReferenceImage"`)).toMatchObject({
      rows: [
        {
          imageId: 1,
          pool: 'trials',
          source: 'core',
          status: 'active',
          answer: '8',
          explanation: 'Explicit act.',
        },
      ],
    });
  });

  it.each([
    ['a missing image', async () => undefined, 99, 'was not found'],
    ['an unpublished image', async () => seedImage(1, { published: false }), 1, 'published'],
    ['a blocked image', async () => seedImage(1, { ingestion: 'Blocked' }), 1, 'blocked'],
  ])('refuses %s', async (_label, setup, imageId, message) => {
    await setup();
    const result = await addCoreImage({ imageId, level: 4, explanation: 'why' });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(message) });
    expect((await db.query(`SELECT 1 FROM "KnightsReferenceImage"`)).rows).toHaveLength(0);
  });

  it('refuses an image that is a hidden check, so it never sits in both pools', async () => {
    await seedImage(1);
    const id = await seedRef(1, { pool: 'hiddenCheck', source: 'harvested' });

    const result = await addCoreImage({ imageId: 1, level: 4, explanation: 'why' });

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('hidden check') });
    expect(await row(id)).toMatchObject({ pool: 'hiddenCheck', source: 'harvested' });
  });

  it('refuses an image that is a mod-confirmed skill check, and leaves it in that pool', async () => {
    await seedImage(1);
    const id = await seedRef(1, { pool: 'skillCheck', source: 'inquisitor' });

    const result = await addCoreImage({ imageId: 1, level: 4, explanation: 'why' });

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('skill check') });
    expect(await row(id)).toMatchObject({ pool: 'skillCheck', source: 'inquisitor' });
  });

  it('refuses an image that is already an active core item', async () => {
    await seedImage(1);
    await seedRef(1, { source: 'core', explanation: 'why' });
    expect(await addCoreImage({ imageId: 1, level: 4, explanation: 'x' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('already'),
    });
  });

  it('turns a fresh or retired item of that image into core', async () => {
    await seedImage(1);
    await seedImage(2);
    const fresh = await seedRef(1, { answer: '4', answers: 5, failures: 1 });
    const retired = await seedRef(2, { source: 'core', status: 'retired', explanation: 'old' });

    expect(await addCoreImage({ imageId: 1, level: 2, explanation: 'new why' })).toEqual({
      ok: true,
    });
    expect(await addCoreImage({ imageId: 2, level: 2, explanation: 'again' })).toEqual({
      ok: true,
    });

    expect(await row(fresh)).toMatchObject({
      source: 'core',
      status: 'active',
      answer: '2',
      explanation: 'new why',
    });
    expect(await row(retired)).toMatchObject({ status: 'active', explanation: 'again' });
  });

  it('refuses an image Acolytes would not be shown, such as one under review', async () => {
    await seedImage(1, { needsReview: 'minor' });
    expect(await addCoreImage({ imageId: 1, level: 4, explanation: 'why' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('review hold'),
    });
  });

  it('refuses an image on a Private post, saying so', async () => {
    await seedImage(1, { availability: 'Private' });
    expect(await addCoreImage({ imageId: 1, level: 4, explanation: 'why' })).toMatchObject({
      ok: false,
      error: 'Image 1 is on a post whose availability Knights does not show.',
    });
  });

  it('starts the answer record over when converting to a different answer, and keeps it for the same one', async () => {
    await seedImage(1);
    await seedImage(2);
    const changed = await seedRef(1, { answer: '4', answers: 9, failures: 5 });
    const same = await seedRef(2, { answer: '4', answers: 9, failures: 5 });

    await addCoreImage({ imageId: 1, level: 8, explanation: 'why' });
    await addCoreImage({ imageId: 2, level: 4, explanation: 'why' });

    expect(await row(changed)).toMatchObject({ answers: 0, failures: 0 });
    expect(await row(same)).toMatchObject({ answers: 9, failures: 5 });
  });

  it('requires a why and a rating level', async () => {
    await seedImage(1);
    expect(await addCoreImage({ imageId: 1, level: 4, explanation: '   ' })).toMatchObject({
      ok: false,
    });
    expect(await addCoreImage({ imageId: 1, level: 3, explanation: 'why' })).toMatchObject({
      ok: false,
    });
  });
});

describe('updateCoreItem', () => {
  it('edits the why and answer of an active core item only', async () => {
    await seedImage(1);
    await seedImage(2);
    const core = await seedRef(1, { source: 'core', explanation: 'old' });
    const fresh = await seedRef(2);

    expect(await updateCoreItem({ id: core, level: 16, explanation: 'better' })).toEqual({
      ok: true,
    });
    expect(await updateCoreItem({ id: fresh, level: 16, explanation: 'x' })).toMatchObject({
      ok: false,
    });

    expect(await row(core)).toMatchObject({ answer: '16', explanation: 'better' });
    expect(await row(fresh)).toMatchObject({ answer: '4', explanation: null });
  });
});

describe('updateCoreItem answer record', () => {
  it('resets the counts when the answer changes, not when only the why does', async () => {
    await seedImage(1);
    const id = await seedRef(1, { source: 'core', explanation: 'old', answers: 12, failures: 7 });

    await updateCoreItem({ id, level: 4, explanation: 'reworded' });
    expect(await row(id)).toMatchObject({ answers: 12, failures: 7 });

    await updateCoreItem({ id, level: 8, explanation: 'reworded' });
    expect(await row(id)).toMatchObject({ answers: 0, failures: 0 });
  });
});

describe('retireReference scope', () => {
  it.each([
    ['a hidden check', { pool: 'hiddenCheck' }],
    ['a pending item, which would skip the spot-check', { status: 'pending' }],
  ])('leaves %s alone', async (_label, o) => {
    await seedImage(1);
    const id = await seedRef(1, o);
    const before = await row(id);

    expect(await retireReference(id)).toMatchObject({ ok: false });
    expect(await row(id)).toEqual(before);
  });
});

describe('retireReference', () => {
  it('retires a core or fresh item and takes it out of the Trials pool', async () => {
    await seedImage(1);
    const id = await seedRef(1, { source: 'core', explanation: 'why' });

    expect(await retireReference(id)).toEqual({ ok: true });

    expect((await row(id)).status).toBe('retired');
    expect((await getCoreItems()).items.map((i) => i.id)).toEqual([id]);
    expect((await getCoreItems()).items[0].status).toBe('retired');
  });

  it('reports an item that is already gone', async () => {
    expect(await retireReference(999)).toMatchObject({ ok: false });
  });
});

describe('promoteToCore', () => {
  it('promotes an active fresh Trials item, keeping its answer, with an optional why', async () => {
    await seedImage(1, { level: 8 });
    const id = await seedRef(1, { answer: '8' });

    expect(await promoteToCore({ id, explanation: '' })).toEqual({ ok: true });

    expect(await row(id)).toMatchObject({
      source: 'core',
      status: 'active',
      answer: '8',
      explanation: null,
      pool: 'trials',
    });
  });

  it.each([
    ['a hidden check', { pool: 'hiddenCheck' }],
    ['a retired item', { status: 'retired' }],
    ['a pending item', { status: 'pending' }],
    ['a core item', { source: 'core' }],
  ])('refuses %s', async (_label, o) => {
    await seedImage(1);
    const id = await seedRef(1, o);
    const before = await row(id);

    expect(await promoteToCore({ id, explanation: 'x' })).toMatchObject({ ok: false });
    expect(await row(id)).toEqual(before);
  });
});

describe('lists', () => {
  it('lists core items with the missing why visible, and fresh Trials items apart from them', async () => {
    await seedImage(1);
    await seedImage(2);
    await seedImage(3);
    await seedImage(4);
    await seedImage(5);
    await seedRef(1, { source: 'core', explanation: 'why' });
    await seedRef(2, { source: 'core', explanation: null });
    await seedRef(3);
    await seedRef(4, { pool: 'hiddenCheck' });
    const pendingId = await seedRef(5, { status: 'pending' });

    expect((await getCoreItems()).items.map((i) => i.imageId).sort()).toEqual([1, 2]);
    expect((await getFreshItems()).items.map((i) => i.imageId)).toEqual([3]);
    expect((await getSpotCheckItems()).items.map((i) => i.id)).toEqual([pendingId]);
  });

  it('flags an item players fail far more than expected, once it has enough answers', async () => {
    for (const id of [1, 2, 3, 4]) await seedImage(id);
    await seedRef(1, { answers: 30, failures: 25 });
    await seedRef(2, { answers: 30, failures: 3 });
    await seedRef(3, { answers: 4, failures: 4 });
    await seedRef(4, { source: 'core', explanation: 'x', answers: 40, failures: 30 });

    const config = { flagMinAnswers: 20, flagFailureRate: 0.6, pageSize: 200 };
    const flagged = (items: { imageId: number; flagged: boolean }[]) =>
      items.filter((i) => i.flagged).map((i) => i.imageId);

    expect(flagged((await getFreshItems(undefined, config)).items)).toEqual([1]);
    expect(flagged((await getCoreItems(undefined, config)).items)).toEqual([4]);
    expect((await getFreshItems(undefined, config)).items[0].imageId).toBe(1);
  });

  it('gives the spot-check only the media, never the image id, name or stored rating', async () => {
    await seedImage(1);
    const id = await seedRef(1, { status: 'pending', answer: '16' });
    expect((await getSpotCheckItems()).items).toEqual([{ id, imageKey: 'key-1' }]);
  });

  it('keeps a flagged item on the first page even when it is the oldest', async () => {
    for (let n = 1; n <= 6; n++) await seedImage(n);
    await seedRef(1, { answers: 40, failures: 38, daysOld: 50 });
    for (let n = 2; n <= 6; n++) await seedRef(n, { daysOld: n });

    const config = { flagMinAnswers: 20, flagFailureRate: 0.6, pageSize: 3 };
    const first = await getFreshItems({ page: 1 }, config);

    expect(first.items.map((i) => i.imageId)).toEqual([1, 2, 3]);
    expect(first.items[0].flagged).toBe(true);
  });

  describe('paging and search', () => {
    const config = { flagMinAnswers: 20, flagFailureRate: 0.6, pageSize: 2 };

    beforeEach(async () => {
      for (let n = 1; n <= 5; n++) await seedImage(n);
      await seedRef(1, { source: 'core', explanation: 'x' });
      await seedRef(2, { source: 'core', explanation: 'x' });
      await seedRef(3, { source: 'core', explanation: 'x' });
      await seedRef(4, { source: 'core', explanation: 'x', status: 'retired' });
      await seedRef(5, { source: 'core', explanation: 'x' });
    });

    const walk = async <T extends { items: unknown[]; total: number }>(
      read: (page: number) => Promise<T>
    ) => [await read(1), await read(2), await read(3)];

    it('returns disjoint consecutive core pages in list order, retired last, with the total', async () => {
      const pages = await walk((page) => getCoreItems({ page }, config));
      expect(pages.map((p) => p.items.map((i) => i.imageId))).toEqual([[1, 2], [3, 5], [4]]);
      expect(pages.map((p) => p.total)).toEqual([5, 5, 5]);
    });

    it('pages fresh items newest first with flagged ones leading, and clamps a page past the end', async () => {
      for (let n = 6; n <= 10; n++) await seedImage(n);
      await seedRef(6, { daysOld: 5 });
      await seedRef(7, { daysOld: 4 });
      await seedRef(8, { daysOld: 3, answers: 40, failures: 39 });
      await seedRef(9, { daysOld: 2 });
      await seedRef(10, { daysOld: 1 });

      const pages = await walk((page) => getFreshItems({ page }, config));
      expect(pages.map((p) => p.items.map((i) => i.imageId))).toEqual([[8, 10], [9, 7], [6]]);
      const beyond = await getFreshItems({ page: 8 }, config);
      expect(beyond.page).toBe(3);
      expect(beyond.items.map((i) => i.imageId)).toEqual([6]);
    });

    it('pages the spot-check oldest first', async () => {
      for (let n = 6; n <= 8; n++) await seedImage(n);
      for (const [n, daysOld] of [
        [6, 1],
        [7, 3],
        [8, 2],
      ]) {
        await seedRef(n, { status: 'pending', daysOld });
      }
      const pages = await walk((page) => getSpotCheckItems({ page }, config));
      expect(pages.map((p) => p.items.length)).toEqual([2, 1, 1]);
      expect(pages.map((p) => p.total)).toEqual([3, 3, 3]);
      expect(pages[0].items.map((i) => i.imageKey)).toEqual(['key-7', 'key-8']);
    });

    it('finds one image by id on each list, and no other tab shows it', async () => {
      await seedImage(11);
      await seedRef(11, { daysOld: 1 });
      await seedImage(12);
      await seedRef(12, { status: 'pending' });

      expect(
        (await getCoreItems({ page: 1, imageId: 3 }, config)).items.map((i) => i.imageId)
      ).toEqual([3]);
      expect(
        (await getFreshItems({ page: 1, imageId: 11 }, config)).items.map((i) => i.imageId)
      ).toEqual([11]);
      expect((await getSpotCheckItems({ page: 1, imageId: 12 }, config)).total).toBe(1);
      expect((await getCoreItems({ page: 1, imageId: 11 }, config)).total).toBe(0);
      expect((await getFreshItems({ page: 1, imageId: 3 }, config)).total).toBe(0);
    });
  });

  it('marks core items whose image Acolytes would no longer be shown', async () => {
    await seedImage(1);
    await seedImage(2, { ingestion: 'Blocked' });
    await seedImage(3, { needsReview: 'minor' });
    await seedImage(4, { published: false });
    for (const n of [1, 2, 3, 4]) await seedRef(n, { source: 'core', explanation: 'x' });

    const shown = Object.fromEntries(
      (await getCoreItems()).items.map((i) => [i.imageId, i.servable])
    );

    expect(shown).toEqual({ 1: true, 2: false, 3: false, 4: false });
  });
});

describe('spotCheckItem', () => {
  it('lets the item into Trials when the blind rating agrees', async () => {
    await seedImage(1);
    const id = await seedRef(1, { status: 'pending', answer: '8' });
    expect(await spotCheckItem({ id, level: 8 })).toEqual({ ok: true, agreed: true });
    expect((await row(id)).status).toBe('active');
  });

  it('keeps the item out when the blind rating disagrees', async () => {
    await seedImage(1);
    const id = await seedRef(1, { status: 'pending', answer: '8' });
    expect(await spotCheckItem({ id, level: 4 })).toEqual({ ok: true, agreed: false });
    expect((await row(id)).status).toBe('retired');
  });

  it('decides an item once', async () => {
    await seedImage(1);
    const id = await seedRef(1, { status: 'pending', answer: '8' });
    await spotCheckItem({ id, level: 4 });
    expect(await spotCheckItem({ id, level: 8 })).toMatchObject({ ok: false });
    expect((await row(id)).status).toBe('retired');
  });
});
