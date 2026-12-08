import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseKnightsSourcesConfig } from '@civitai/shared/new-order';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { matureRestrictedBaseModels } from '~/shared/constants/basemodel.constants';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

/**
 * Restricted review (docs/features/knights-sources.md): the selector, the arrival hooks, the backlog and
 * close modes of `knights.enqueue`, and the revert, against real tables. Only the process boundaries are stood in:
 * the database clients point at this PGlite and the sources switch is the sys Redis value.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const h = vi.hoisted(() => ({
  pg: undefined as unknown as PGlite,
  /** Statements the app's Kysely clients sent. */
  queries: 0,
}));

vi.mock('~/server/db/kyselyDb', async (importOriginal) => {
  const { pgliteKysely: client } = await import('~/__tests__/pglite-kysely');
  const counted = client(() => {
    h.queries++;
    return h.pg;
  });
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    kyselyRead: counted,
    kyselyWrite: counted,
  };
});

import { reconcileRestrictedImages } from '~/server/jobs/reconcile-restricted-images';
import {
  KNIGHTS_SOURCE_RESTRICTED_REVIEW,
  RESTRICTED_REVIEW_CLOSED_REASON,
  closeRestrictedReview,
  queueRestrictedReviewBacklog,
  restrictedReviewCandidates,
  revertRestrictedReviewLifts,
  runRestrictedReviewDrip,
} from '~/server/services/knights/restricted-review';
import { offerImagesToKnights } from '~/server/services/knights/sampling';
import {
  clearKnightsSourcesConfigCache,
  queueScanSampleForKnights,
} from '~/server/services/knights/sources';
import { flagImagesOnRestrictedVersions } from '~/server/services/restricted-images.service';

const R = 4;
const PG13 = 2;
const X = 8;
const Q = 'knights.image.nsfwLevel';
const RESTRICTED_BASE = matureRestrictedBaseModels('images')[0];
const LIVE = '2020-01-01';
const db = pgliteKysely(() => h.pg);

const config = (fields: Record<string, unknown> = {}) =>
  parseKnightsSourcesConfig(JSON.stringify({ enabled: true, ...fields }));
/** The sources switch as the moderator Config page stores it. Rates 0: only restricted review can queue. */
const sources = (fields: Record<string, unknown> = {}) =>
  redisMock.sysRedis.get.mockResolvedValue(
    JSON.stringify({ enabled: true, sfwRate: 0, nsfwRate: 0, ...fields })
  );

async function post(id: number, publishedAt: string | null = LIVE) {
  await h.pg.query(`INSERT INTO "Post" (id, "publishedAt") VALUES ($1, $2)`, [id, publishedAt]);
}

/** A restricted R image, Scanned and unlocked, on `postId`: what the selector takes unless a test changes it. */
async function restricted(ids: number[], postId = 1, fields: Record<string, unknown> = {}) {
  for (const id of ids) {
    await h.pg.query(
      `INSERT INTO "Image" (id, "postId", "nsfwLevel", "modelRestricted", url) VALUES ($1, $2, $3, true, $4)`,
      [id, postId, R, `file-${id}`]
    );
    for (const [column, value] of Object.entries(fields))
      await h.pg.query(`UPDATE "Image" SET "${column}" = $1 WHERE id = $2`, [value, id]);
  }
}

const queued = async () =>
  (
    await h.pg.query<{
      imageId: number;
      source: string;
      priority: number;
      status: string;
      reason: string | null;
    }>(
      `SELECT "imageId", source, priority, status, reason FROM "KnightsQueueItem" ORDER BY "imageId"`
    )
  ).rows;
const queuedIds = async () => (await queued()).map((q) => q.imageId);

async function item(
  imageId: number,
  fields: { source?: string; status?: string; reason?: string; appliedAt?: string } = {}
) {
  const { rows } = await h.pg.query<{ id: number }>(
    `INSERT INTO "KnightsQueueItem" ("questionKey", "imageId", source, "minRank", "votesNeeded", status, reason, "appliedAt", "resolvedValue")
     VALUES ($1, $2, $3, 'Knight', 5, $4, $5, $6, CASE WHEN $4 = 'Resolved' THEN '2' END) RETURNING id`,
    [
      Q,
      imageId,
      fields.source ?? KNIGHTS_SOURCE_RESTRICTED_REVIEW,
      fields.status ?? 'Open',
      fields.reason ?? null,
      fields.appliedAt ?? null,
    ]
  );
  return rows[0].id;
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

// Integers typed as Prisma sends them: untyped, `"modelVersionId" IN ($1)` compares int to text.
const INT4_OID = 23;

beforeAll(async () => {
  h.pg = new PGlite();
  await h.pg.exec(
    `CREATE TABLE "ImageCdnModeratorDelete" ("imageId" INTEGER PRIMARY KEY, url TEXT NOT NULL, "csamReview" BOOLEAN NOT NULL DEFAULT true);
     CREATE TABLE "Post" (id integer PRIMARY KEY, "publishedAt" timestamp, availability text NOT NULL DEFAULT 'Public', "modelVersionId" integer);
     CREATE TABLE "Image" (
       id integer PRIMARY KEY, "needsReview" text, "acceptableMinor" boolean NOT NULL DEFAULT false,
       type text NOT NULL DEFAULT 'image', "nsfwLevel" integer NOT NULL DEFAULT 1,
       ingestion text NOT NULL DEFAULT 'Scanned', "blockedFor" text, "postId" integer,
       poi boolean NOT NULL DEFAULT false, minor boolean NOT NULL DEFAULT false,
       "userId" integer NOT NULL DEFAULT 1, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
       "tosViolation" boolean NOT NULL DEFAULT false, url text,
       "modelRestricted" boolean NOT NULL DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}'
     );
     CREATE TABLE "User" (id INTEGER PRIMARY KEY, "deletedAt" TIMESTAMP, "bannedAt" TIMESTAMP, muted BOOLEAN NOT NULL DEFAULT false);
     CREATE TABLE "Model" (id INTEGER PRIMARY KEY, status TEXT NOT NULL, availability TEXT NOT NULL, "deletedAt" TIMESTAMP);
     CREATE TABLE "ModelVersion" (id INTEGER PRIMARY KEY, "modelId" INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'Published', availability TEXT NOT NULL DEFAULT 'Public', "baseModel" text NOT NULL DEFAULT 'SD 1.5');
     CREATE TABLE "ImageResourceNew" ("imageId" int NOT NULL, "modelVersionId" int NOT NULL, PRIMARY KEY ("imageId", "modelVersionId"));
     CREATE TABLE "CsamReport" (id SERIAL PRIMARY KEY, "userId" INTEGER, images JSONB NOT NULL DEFAULT '[]', details JSONB);
     CREATE TABLE "ImageRatingRequest" (
       "imageId" integer NOT NULL, "userId" integer NOT NULL, "nsfwLevel" integer NOT NULL,
       status text NOT NULL DEFAULT 'Pending', PRIMARY KEY ("imageId", "userId")
     );
     CREATE TABLE "ModActivity" (
       id SERIAL PRIMARY KEY, "userId" integer, activity text NOT NULL, "entityType" text, "entityId" integer,
       "createdAt" timestamp NOT NULL DEFAULT now(), details jsonb
     );`
  );
  await applyCsamReportListing((sql) => h.pg.exec(sql));
  await h.pg.exec(
    readFileSync(
      path.resolve(
        __dirname,
        '../../../../packages/civitai-db-schema/prisma/migrations/20261210120000_knights_v2_tables/migration.sql'
      ),
      'utf8'
    )
  );
  dbMock.dbWrite.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray | Prisma.Sql,
    ...values: unknown[]
  ) => {
    const { Prisma: P } = await import('@prisma/client');
    const sql = Array.isArray(strings)
      ? P.sql(strings as TemplateStringsArray, ...values)
      : (strings as Prisma.Sql);
    const paramTypes = sql.values.map((v) => (Number.isInteger(v) ? INT4_OID : 0));
    return (await h.pg.query(sql.text, sql.values, { paramTypes })).rows;
  }) as never);
});

afterAll(async () => {
  await h.pg?.close();
});

beforeEach(async () => {
  await h.pg.exec(
    `DELETE FROM "KnightsVote"; DELETE FROM "KnightsQueueItem"; DELETE FROM "ImageRatingRequest"; DELETE FROM "ImageResourceNew";
     DELETE FROM "ModelVersion"; DELETE FROM "CsamReport"; DELETE FROM "ModActivity"; DELETE FROM "Image"; DELETE FROM "Post";`
  );
  clearKnightsSourcesConfigCache();
  redisMock.sysRedis.get.mockResolvedValue(null);
  h.queries = 0;
});

// A held image is excluded; a plain restricted image is the control.
describe('restrictedReviewCandidates', () => {
  it.each([
    ['held for CSAM review', { needsReview: 'csam' }],
    ['held for minor review', { needsReview: 'minor' }],
    ['held for POI review', { needsReview: 'poi' }],
    ['flagged minor', { minor: true }],
    ['an acceptable minor', { acceptableMinor: true }],
    ['flagged as a real person', { poi: true }],
    ['ToS-violating', { tosViolation: true }],
    ['blocked', { blockedFor: 'moderated' }],
    ['not yet scanned', { ingestion: 'Pending' }],
    ['moderator-locked', { nsfwLevelLocked: true }],
  ])('selects the plain restricted R image and not one %s', async (_label, fields) => {
    await post(1);
    await restricted([10]);
    await restricted([11], 1, fields);

    expect(await restrictedReviewCandidates(db, { level: R, limit: 10 })).toEqual([10]);
  });

  it('selects neither an image listed on a CSAM report nor one whose owner is', async () => {
    await post(1);
    await restricted([10]);
    await restricted([11]);
    await restricted([12], 1, { userId: 5 });
    await h.pg.query(`INSERT INTO "CsamReport" ("userId", images) VALUES (99, '[{"id": 11}]')`);
    await h.pg.query(`INSERT INTO "CsamReport" ("userId") VALUES (5)`);

    expect(await restrictedReviewCandidates(db, { level: R, limit: 10 })).toEqual([10]);
  });

  it('skips a draft post, an image that already had an item, another level, and an unrestricted image', async () => {
    await post(1);
    await post(2, null);
    await restricted([10, 11, 13]);
    await restricted([12], 2);
    await restricted([14], 1, { nsfwLevel: X });
    await restricted([15], 1, { modelRestricted: false });
    await item(11, { source: 'scan-sample', status: 'Resolved', appliedAt: LIVE });
    await item(13, { source: 'owner-rating', status: 'Closed', reason: 'expired' });

    expect(await restrictedReviewCandidates(db, { level: R, limit: 10 })).toEqual([10]);
  });

  it('takes the newest first, up to the limit, within the ids it is given', async () => {
    await post(1);
    await restricted([10, 11, 12, 13]);

    expect(await restrictedReviewCandidates(db, { level: R, limit: 2 })).toEqual([13, 12]);
    expect(
      await restrictedReviewCandidates(db, { level: R, limit: 10, imageIds: [10, 12] })
    ).toEqual([12, 10]);
  });
});

// The backlog reads restricted ids a page at a time, newest first, and selects among each page; these seed more than one page.
describe('restrictedReviewCandidates over the whole backlog', () => {
  /** Restricted R images `from`..`to` on post 1, Scanned and unlocked, with `set` applied to all of them. */
  const bulk = (from: number, to: number, set = '') =>
    h.pg.exec(
      `INSERT INTO "Image" (id, "postId", "nsfwLevel", "modelRestricted", url)
         SELECT g, 1, ${R}, true, 'file-' || g FROM generate_series(${from}, ${to}) g;
       ${set ? `UPDATE "Image" SET ${set} WHERE id BETWEEN ${from} AND ${to};` : ''}`
    );

  it('keeps reading older pages when the newest hold no candidate', async () => {
    await post(1);
    await bulk(1, 1000);
    await bulk(1001, 2500, `"needsReview" = 'csam'`);

    expect(await restrictedReviewCandidates(db, { level: R, limit: 3 })).toEqual([1000, 999, 998]);
  });

  it('collects newest first across pages, up to the limit', async () => {
    await post(1);
    await bulk(1, 2500);

    const ids = await restrictedReviewCandidates(db, { level: R, limit: 1500 });
    expect(ids).toEqual(Array.from({ length: 1500 }, (_, i) => 2500 - i));
  });

  it('returns every candidate when the backlog is smaller than the limit', async () => {
    await post(1);
    await bulk(1, 1200);
    await bulk(1201, 1300, `"nsfwLevelLocked" = true`);

    const ids = await restrictedReviewCandidates(db, { level: R, limit: 2000 });
    expect(ids).toHaveLength(1200);
    expect([ids[0], ids.at(-1)]).toEqual([1200, 1]);
  });

  // Unscoped, the selector's filters let the planner scan whole-table indexes; scoped by ids it reads rows by key.
  it('runs the selector only over a list of ids, never over the whole Image table', async () => {
    await post(1);
    await bulk(1, 1500);
    const statements: string[] = [];
    const query = h.pg.query.bind(h.pg);
    const spy = vi.spyOn(h.pg, 'query').mockImplementation(((text: string, ...rest: never[]) => {
      statements.push(text);
      return query(text, ...rest);
    }) as never);
    try {
      await restrictedReviewCandidates(db, { level: R, limit: 1200 });
    } finally {
      spy.mockRestore();
    }

    const selector = statements.filter((s) => s.includes('from "Image" as "img"'));
    expect(selector.length).toBeGreaterThan(0);
    expect(selector.every((s) => s.includes('"img"."id" in ('))).toBe(true);
  });
});

describe('arrivals', () => {
  it('queues a restricted R image at priority 0 when its post goes live, beside an owner rating at 1, whatever the rates', async () => {
    await post(1);
    await restricted([10]);
    await h.pg.query(`INSERT INTO "Image" (id, "postId", "nsfwLevel") VALUES (20, 1, 1)`);
    await h.pg.query(
      `INSERT INTO "ImageRatingRequest" ("imageId", "userId", "nsfwLevel") VALUES (20, 1, 1)`
    );

    await offerImagesToKnights(db, {
      scope: { postIds: [1] },
      now: new Date(),
      config: config({ sfwRate: 0, nsfwRate: 0 }),
    });

    expect(await queued()).toMatchObject([
      { imageId: 10, source: KNIGHTS_SOURCE_RESTRICTED_REVIEW, priority: 0 },
      { imageId: 20, source: 'owner-rating', priority: 1 },
    ]);
  });

  // Restricted review is served first, so its half runs before the owner-rating half.
  it('queues a restricted R image its owner asked to rate once, as restricted review at priority 0', async () => {
    await post(1);
    await restricted([10]);
    await h.pg.query(
      `INSERT INTO "ImageRatingRequest" ("imageId", "userId", "nsfwLevel") VALUES (10, 1, 4)`
    );

    await offerImagesToKnights(db, {
      scope: { postIds: [1] },
      now: new Date(),
      config: config({ sfwRate: 0, nsfwRate: 0 }),
    });

    expect(await queued()).toMatchObject([
      { imageId: 10, source: KNIGHTS_SOURCE_RESTRICTED_REVIEW, priority: 0 },
    ]);
    expect(await queued()).toHaveLength(1);
  });

  it('queues a restricted R image at priority 0 when its scan lands on a live post, whatever the draw', async () => {
    sources();
    await post(1);
    await restricted([10]);

    await queueScanSampleForKnights({ imageId: 10, nsfw: true, modelRestricted: true }, () => 0.99);

    expect(await queued()).toMatchObject([
      { imageId: 10, source: KNIGHTS_SOURCE_RESTRICTED_REVIEW, priority: 0 },
    ]);
  });

  it('makes no query for a scanned row that is not restricted', async () => {
    sources();

    await queueScanSampleForKnights(
      { imageId: 10, nsfw: true, modelRestricted: false },
      () => 0.99
    );

    expect(h.queries).toBe(0);
  });

  it('still samples a restricted image the review does not take, at its draw and rate', async () => {
    sources({ sfwRate: 1 });
    await post(1);
    await restricted([10], 1, { nsfwLevel: 1 });

    await queueScanSampleForKnights({ imageId: 10, nsfw: false, modelRestricted: true }, () => 0);

    expect(await queued()).toMatchObject([{ imageId: 10, source: 'scan-sample', priority: 1 }]);
  });

  it('queues a restricted R image at priority 0 when a resource write flags it on a live post', async () => {
    sources();
    await post(1);
    await h.pg.query(`INSERT INTO "ModelVersion" (id, "baseModel") VALUES (1, $1)`, [
      RESTRICTED_BASE,
    ]);
    await h.pg.query(`INSERT INTO "Image" (id, "postId", "nsfwLevel") VALUES (10, 1, $1)`, [R]);
    await h.pg.query(`INSERT INTO "ImageResourceNew" VALUES (10, 1)`);

    await flagImagesOnRestrictedVersions({ modelVersionIds: [1], imageIds: [10] });

    expect(await queued()).toMatchObject([
      { imageId: 10, source: KNIGHTS_SOURCE_RESTRICTED_REVIEW, priority: 0 },
    ]);
  });

  it('queues nothing from any arrival while the sources are switched off', async () => {
    redisMock.sysRedis.get.mockResolvedValue(JSON.stringify({ enabled: false }));
    await post(1);
    await restricted([10, 11]);
    await h.pg.query(`INSERT INTO "ModelVersion" (id, "baseModel") VALUES (1, $1)`, [
      RESTRICTED_BASE,
    ]);
    await h.pg.query(`INSERT INTO "Image" (id, "postId", "nsfwLevel") VALUES (12, 1, $1)`, [R]);
    await h.pg.query(`INSERT INTO "ImageResourceNew" VALUES (12, 1)`);

    await offerImagesToKnights(db, {
      scope: { postIds: [1] },
      now: new Date(),
      config: parseKnightsSourcesConfig(JSON.stringify({ enabled: false })),
    });
    await queueScanSampleForKnights({ imageId: 11, nsfw: true, modelRestricted: true }, () => 0);
    await flagImagesOnRestrictedVersions({ modelVersionIds: [1], imageIds: [12] });

    expect(await queued()).toEqual([]);
  });

  it('queues only the newest 100 of 150 live R images a version merge flags', async () => {
    sources();
    await post(1);
    await h.pg.query(`INSERT INTO "ModelVersion" (id, "baseModel") VALUES (1, $1)`, [
      RESTRICTED_BASE,
    ]);
    for (const id of range(1001, 150)) {
      await h.pg.query(`INSERT INTO "Image" (id, "postId", "nsfwLevel") VALUES ($1, 1, $2)`, [
        id,
        R,
      ]);
      await h.pg.query(`INSERT INTO "ImageResourceNew" VALUES ($1, 1)`, [id]);
    }

    await flagImagesOnRestrictedVersions({ modelVersionIds: [1] });

    expect(await queuedIds()).toEqual(range(1051, 100));
  });

  // The resource write waits on the offer, so it reads one page of the newest flagged ids; older R images are left
  // to the backlog mode.
  it('offers only the newest 1,000 images a version merge flags, leaving older R images to the backlog', async () => {
    sources();
    await post(1);
    await h.pg.query(`INSERT INTO "ModelVersion" (id, "baseModel") VALUES (1, $1)`, [
      RESTRICTED_BASE,
    ]);
    await h.pg.query(
      `INSERT INTO "Image" (id, "postId", "nsfwLevel")
       SELECT id, 1, CASE WHEN id <= 1050 THEN ${R} ELSE 8 END FROM generate_series(1001, 2050) id`
    );
    await h.pg.query(
      `INSERT INTO "ImageResourceNew" SELECT id, 1 FROM generate_series(1001, 2050) id`
    );

    await flagImagesOnRestrictedVersions({ modelVersionIds: [1] });

    expect(await queuedIds()).toEqual([]);
  });

  it('queues only the newest 100 of 150 live R images the hourly reconcile flags across its chunks', async () => {
    sources();
    await post(1);
    // One version per image, so the images fall in more than one `VERSIONS_PER_CHUNK` chunk.
    for (const id of range(1001, 150)) {
      await h.pg.query(`INSERT INTO "ModelVersion" (id, "baseModel") VALUES ($1, $2)`, [
        id,
        RESTRICTED_BASE,
      ]);
      await h.pg.query(`INSERT INTO "Image" (id, "postId", "nsfwLevel") VALUES ($1, 1, $2)`, [
        id,
        R,
      ]);
      await h.pg.query(`INSERT INTO "ImageResourceNew" VALUES ($1, $1)`, [id]);
    }

    const result = (await reconcileRestrictedImages.run({}).result) as { flagged: number };

    expect(result.flagged).toBe(150);
    expect(await queuedIds()).toEqual(range(1051, 100));
  });
});

describe('queueRestrictedReviewBacklog', () => {
  it('counts without inserting on a dry run, then queues at priority 0', async () => {
    await post(1);
    await restricted([10, 11]);

    expect(
      await queueRestrictedReviewBacklog(db, { level: R, limit: 10, dryRun: true, now: new Date() })
    ).toMatchObject({ selected: 2, enqueued: 0 });
    expect(await queued()).toEqual([]);

    expect(
      await queueRestrictedReviewBacklog(db, {
        level: R,
        limit: 10,
        dryRun: false,
        now: new Date(),
      })
    ).toMatchObject({ selected: 2, enqueued: 2 });
    expect(await queued()).toMatchObject([
      { imageId: 10, source: KNIGHTS_SOURCE_RESTRICTED_REVIEW, priority: 0 },
      { imageId: 11, source: KNIGHTS_SOURCE_RESTRICTED_REVIEW, priority: 0 },
    ]);
  });

  it('queues again an image whose only item the close mode closed', async () => {
    await post(1);
    await restricted([10]);
    await item(10, { status: 'Closed', reason: RESTRICTED_REVIEW_CLOSED_REASON });

    expect(
      await queueRestrictedReviewBacklog(db, {
        level: R,
        limit: 10,
        dryRun: false,
        now: new Date(),
      })
    ).toMatchObject({ selected: 1, enqueued: 1 });
    expect(await queued()).toMatchObject([
      { imageId: 10, status: 'Closed' },
      { imageId: 10, status: 'Open', priority: 0 },
    ]);
  });
});

describe('runRestrictedReviewDrip', () => {
  const drip = (fields: Record<string, unknown>) =>
    runRestrictedReviewDrip(db, { config: config(fields), now: new Date() });

  it('tops the open restricted-review items up to the drip, newest first', async () => {
    await post(1);
    await restricted([10, 11, 12, 13, 14]);

    expect(await drip({ restrictedReviewDrip: 3 })).toMatchObject({ open: 0, enqueued: 3 });
    expect(await queued()).toEqual(
      [12, 13, 14].map((imageId) => ({
        imageId,
        source: KNIGHTS_SOURCE_RESTRICTED_REVIEW,
        priority: 0,
        status: 'Open',
        reason: null,
      }))
    );
  });

  it('counts the items still open against the drip, so a slow hour does not pile up', async () => {
    await post(1);
    await restricted([10, 11, 12, 13, 14]);
    await item(14);
    await item(13);

    expect(await drip({ restrictedReviewDrip: 3 })).toMatchObject({ open: 2, enqueued: 1 });
    expect(await queuedIds()).toEqual([12, 13, 14]);
  });

  it('queues nothing while the open items already meet the drip', async () => {
    await post(1);
    await restricted([10, 11, 12]);
    await item(12);
    await item(11);

    expect(await drip({ restrictedReviewDrip: 2 })).toMatchObject({ open: 2, enqueued: 0 });
    expect(await queuedIds()).toEqual([11, 12]);
  });

  it.each([
    ['the sources switch is off', { enabled: false, restrictedReviewDrip: 3 }, 'off'],
    ['no drip is set', {}, 'no-drip'],
    ['the drip is 0', { restrictedReviewDrip: 0 }, 'no-drip'],
  ])('queues nothing when %s', async (_label, fields, skipped) => {
    await post(1);
    await restricted([10, 11]);

    expect(await drip(fields)).toEqual({ skipped });
    expect(await queuedIds()).toEqual([]);
  });

  it('queues nothing when the switch could not be read', async () => {
    await post(1);
    await restricted([10, 11]);

    expect(await runRestrictedReviewDrip(db, { config: null, now: new Date() })).toEqual({
      skipped: 'unreadable',
    });
    expect(await queuedIds()).toEqual([]);
  });
});

describe('closeRestrictedReview', () => {
  it('closes Open, Resolved-unapplied and Inquisitor restricted-review items and no other', async () => {
    await post(1);
    await restricted(range(10, 7));
    const open = await item(10);
    const unapplied = await item(11, { status: 'Resolved' });
    const inquisitor = await item(12, { status: 'Inquisitor' });
    await item(13, { status: 'Resolved', appliedAt: LIVE });
    await item(14, { source: 'scan-sample' });
    await item(15, { source: 'owner-rating', status: 'Inquisitor' });
    await h.pg.query(
      `INSERT INTO "KnightsVote" ("itemId", "playerId", "questionKey", "imageId", stage, answer, weight) VALUES ($1, 3, $2, 10, 'Knight', '2', 1)`,
      [open, Q]
    );

    const dry = await closeRestrictedReview(db, { dryRun: true, now: new Date() });
    expect(dry).toEqual({ open: 1, resolvedUnapplied: 1, inquisitor: 1, closed: 0 });
    expect((await queued()).filter((q) => q.status === 'Closed')).toEqual([]);

    expect(await closeRestrictedReview(db, { dryRun: false, now: new Date() })).toEqual({
      open: 1,
      resolvedUnapplied: 1,
      inquisitor: 1,
      closed: 3,
    });
    const after = await h.pg.query<{ id: number; status: string; reason: string | null }>(
      `SELECT id, status, reason FROM "KnightsQueueItem" ORDER BY "imageId"`
    );
    expect(after.rows.filter((r) => r.status === 'Closed').map((r) => r.id)).toEqual([
      open,
      unapplied,
      inquisitor,
    ]);
    expect(
      after.rows
        .filter((r) => r.status === 'Closed')
        .every((r) => r.reason === RESTRICTED_REVIEW_CLOSED_REASON)
    ).toBe(true);
    const votes = await h.pg.query<{ verdict: string }>(`SELECT verdict FROM "KnightsVote"`);
    expect(votes.rows).toEqual([{ verdict: 'inconclusive' }]);
  });
});

describe('revertRestrictedReviewLifts', () => {
  const SINCE = new Date('2026-11-30T00:00:00.000Z');
  const lift = (imageId: number, createdAt: string, details: Record<string, unknown> = {}) =>
    h.pg.query(
      `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", "createdAt", details)
       VALUES (3, 'setNsfwLevelKono', 'image', $1, $2, $3)`,
      [
        imageId,
        createdAt,
        JSON.stringify({
          from: R,
          to: PG13,
          itemId: 1,
          stage: 'Knight',
          tally: 5,
          lifted: true,
          ...details,
        }),
      ]
    );
  const knightsLocked = (ids: number[], fields: Record<string, unknown> = {}) =>
    restricted(ids, 1, {
      nsfwLevel: PG13,
      nsfwLevelLocked: true,
      metadata: JSON.stringify({ nsfwLevelReason: 'Knights Vote' }),
      ...fields,
    });

  beforeEach(async () => {
    await post(1);
    await knightsLocked([10, 12, 13]);
    // A moderator re-rated these since the lift.
    await knightsLocked([11], { nsfwLevel: 1, metadata: '{}' });
    await knightsLocked([15], { metadata: '{}' });
    await knightsLocked([14]);
    for (const id of [10, 11, 12, 13, 15]) await lift(id, '2026-11-30 12:00:00');
    await lift(14, '2026-11-29 12:00:00'); // before the window
    await lift(16, '2026-11-30 12:00:00', { lifted: false });
  });

  // Stands in for the moderator path of `updateImageNsfwLevel`, which refuses a blocked image.
  const rerated: [number, number][] = [];
  const rerate = async (imageId: number, nsfwLevel: number) => {
    if (imageId === 12) throw new Error('This image is blocked: lift the block before rating it.');
    rerated.push([imageId, nsfwLevel]);
    await h.pg.query(`UPDATE "Image" SET "nsfwLevel" = $1, metadata = '{}' WHERE id = $2`, [
      nsfwLevel,
      imageId,
    ]);
  };

  it('lists what it would revert on a dry run and writes nothing', async () => {
    rerated.length = 0;
    const result = await revertRestrictedReviewLifts(db, { since: SINCE, dryRun: true }, rerate);

    expect(result.reverted).toEqual([]);
    expect(result.wouldRevert).toEqual([
      { imageId: 10, from: R, to: PG13 },
      { imageId: 12, from: R, to: PG13 },
      { imageId: 13, from: R, to: PG13 },
    ]);
    expect(result.skipped).toEqual([
      { imageId: 11, reason: 'level-changed' },
      { imageId: 15, reason: 'not-knights-locked' },
    ]);
    expect(rerated).toEqual([]);
  });

  it('restores `from` one image at a time, skipping one a moderator re-rated and continuing past a blocked one', async () => {
    rerated.length = 0;
    const result = await revertRestrictedReviewLifts(
      db,
      { since: SINCE, until: new Date('2026-12-01T00:00:00.000Z'), dryRun: false },
      rerate
    );

    expect(result.reverted).toEqual([
      { imageId: 10, from: R, to: PG13 },
      { imageId: 13, from: R, to: PG13 },
    ]);
    expect(result.skipped).toEqual([
      { imageId: 11, reason: 'level-changed' },
      { imageId: 12, reason: 'This image is blocked: lift the block before rating it.' },
      { imageId: 15, reason: 'not-knights-locked' },
    ]);
    const levels = await h.pg.query<{ id: number; nsfwLevel: number }>(
      `SELECT id, "nsfwLevel" FROM "Image" WHERE id IN (10, 12, 13, 14) ORDER BY id`
    );
    expect(levels.rows).toEqual([
      { id: 10, nsfwLevel: R },
      { id: 12, nsfwLevel: PG13 },
      { id: 13, nsfwLevel: R },
      { id: 14, nsfwLevel: PG13 },
    ]);
  });

  it('leaves out a lift logged after `until`, which an open window takes', async () => {
    await knightsLocked([17]);
    await lift(17, '2026-12-01 12:00:00');
    const listed = async (until?: Date) =>
      (
        await revertRestrictedReviewLifts(
          db,
          { since: SINCE, until, imageIds: [17], dryRun: true },
          rerate
        )
      ).wouldRevert.map((r) => r.imageId);

    expect(await listed(new Date('2026-12-01T00:00:00.000Z'))).toEqual([]);
    expect(await listed()).toEqual([17]);
  });

  it('restores the level before the latest lift of an image lifted twice', async () => {
    rerated.length = 0;
    await knightsLocked([18]);
    await lift(18, '2026-11-30 10:00:00', { from: 8 });
    await lift(18, '2026-11-30 14:00:00', { from: R });

    const result = await revertRestrictedReviewLifts(
      db,
      { since: SINCE, imageIds: [18], dryRun: false },
      rerate
    );

    expect(result.reverted).toEqual([{ imageId: 18, from: R, to: PG13 }]);
    expect(rerated).toEqual([[18, R]]);
  });

  it('reverts only the images it is given', async () => {
    rerated.length = 0;
    const result = await revertRestrictedReviewLifts(
      db,
      { since: SINCE, imageIds: [13], dryRun: false },
      rerate
    );

    expect(result.reverted).toEqual([{ imageId: 13, from: R, to: PG13 }]);
    expect(rerated).toEqual([[13, R]]);
  });
});
