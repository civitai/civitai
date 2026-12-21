import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import type * as Caches from '~/server/redis/caches';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { IMAGE_WRITE_TABLES_SQL, withholdImageSql } from '~/__tests__/pglite-image-writes';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  minorFlagHeldOnLiftSql,
  ownerSelfFlagHeldSql,
} from '@civitai/shared/minor-review-activity';
import { getUsageLimitDef } from '~/shared/constants/usage-limits';

// Policy: an owner may flag their own image as showing a minor and ask a moderator to review the
// flag; only a moderator clears it. A flag on an image rated above PG-13 also sends it to the minor
// review queue (the minor = S0 rule).

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

const metadataRefresh = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return {
    ...actual,
    imageMetadataCache: { ...actual.imageMetadataCache, refresh: metadataRefresh },
  };
});

const IMAGE = 1;
const OWNER = 99;
const OTHER = 100;

// No close in afterAll: the reindex side effects retry against tables this schema lacks, and closing
// PGlite under an in-flight query hangs the worker.
beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(IMAGE_WRITE_TABLES_SQL);
  await holder.db.exec(`INSERT INTO "User" (id) VALUES (${OWNER}), (${OTHER});
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text,
      activity text, "entityId" int, details jsonb, "createdAt" timestamp NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" boolean NOT NULL DEFAULT true);
    CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
    DO $$ BEGIN CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Model');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    CREATE TABLE IF NOT EXISTS "Appeal" ("entityType" "EntityType", "entityId" int, status "AppealStatus");`);
  const raw = pgliteRaw(holder.db);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
});

const seed = async (cols: Record<string, string | number | boolean | null> = {}) => {
  const row = { nsfwLevel: 1, minor: false, needsReview: null, blockedFor: null, ...cols };
  const names = Object.keys(row).map((k) => `"${k}"`);
  const values = Object.values(row).map((v) =>
    v === null ? 'NULL' : typeof v === 'string' ? `'${v}'` : v
  );
  await holder.db.exec(`
    DELETE FROM "Image"; DELETE FROM "ModActivity";
    INSERT INTO "Image" (id, url, "userId", ${names.join(', ')})
    VALUES (${IMAGE}, 'https://example.com/a.jpeg', ${OWNER}, ${values.join(', ')});
  `);
};

beforeEach(() => seed());

const { ownerFlagImageMinor, requestImageMinorReview, getOwnerMinorReviewState } = await import(
  '~/server/services/image-owner-minor.service'
);
const { handleUnblockImages, toggleImageFlag } = await import('~/server/services/image.service');
const { notifications } = await import('~/server/notifications/client');

const image = async () =>
  (
    await holder.db.query<{ minor: boolean; needsReview: string | null }>(
      `SELECT minor, "needsReview" FROM "Image" WHERE id = ${IMAGE}`
    )
  ).rows[0];
const log = async () =>
  (
    await holder.db.query<{ userId: number; activity: string; details: { by: string } }>(
      `SELECT "userId", activity, details FROM "ModActivity" WHERE "entityId" = ${IMAGE} ORDER BY id`
    )
  ).rows;
/** Rows the owner logged in the last hour on other images: `queued` of them sent an image to the queue. */
const ownerLogged = (queued: { activity: string; queued: boolean }[], actor = OWNER) =>
  holder.db.exec(
    queued
      .map(
        (r, i) => `INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details,
          "createdAt") VALUES (${actor}, 'image', '${r.activity}', ${1000 + i},
          '{"by":"owner","queued":${r.queued}}', now() - interval '1 hour')`
      )
      .join(';')
  );
const queuedRows = (activity: string, n: number) =>
  Array.from({ length: n }, () => ({ activity, queued: true }));

const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof TRPCError ? e.code : String(e))
  );

describe('owner flags their image as minor', () => {
  it('sets the flag and logs the owner as the actor', async () => {
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: false,
    });
    expect(await image()).toEqual({ minor: true, needsReview: null });
    expect(await log()).toEqual([
      { userId: OWNER, activity: 'minor:true', details: { by: 'owner', queued: false } },
    ]);
  });

  it('refuses a user who does not own the image', async () => {
    expect(await code(ownerFlagImageMinor({ imageId: IMAGE, userId: OTHER }))).toBe('NOT_FOUND');
    expect(await image()).toEqual({ minor: false, needsReview: null });
    expect(await log()).toEqual([]);
  });

  it('refuses a blocked image', async () => {
    await seed({ blockedFor: 'Moderated' });
    expect(await code(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER }))).toBe('NOT_FOUND');
    expect((await image()).minor).toBe(false);
  });

  it('cannot clear the flag: on a flagged image it changes nothing', async () => {
    await seed({ minor: true });
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: false,
      queued: false,
    });
    expect((await image()).minor).toBe(true);
    expect(await log()).toEqual([]);
  });

  it('sends an image rated above PG-13 to the minor review queue (minor = S0)', async () => {
    await seed({ nsfwLevel: 4 });
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: true,
    });
    expect(await image()).toEqual({ minor: true, needsReview: 'minor' });
  });

  it('leaves a PG-13 image out of the queue', async () => {
    await seed({ nsfwLevel: 2 });
    await ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER });
    expect(await image()).toEqual({ minor: true, needsReview: null });
  });

  it('refuses an image the scan has not rated yet', async () => {
    await seed({ nsfwLevel: 0, ingestion: 'Pending' });
    expect(await code(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER }))).toBe('NOT_FOUND');
    expect((await image()).minor).toBe(false);
  });

  const ruled = (activity: string, daysAgo: number) =>
    holder.db
      .exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", "createdAt")
      VALUES (5, 'image', '${activity}', ${IMAGE}, now() - interval '${daysAgo} days')`);

  it.each(['minorQueueAccept', 'clearMinor'])(
    'flags without queueing again within 7 days of a moderator %s',
    async (activity) => {
      await seed({ nsfwLevel: 8 });
      await ruled(activity, 1);
      await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
        flagged: true,
        queued: false,
      });
      expect(await image()).toEqual({ minor: true, needsReview: null });
    }
  );

  it('queues again once the moderator ruling is older than 7 days', async () => {
    await seed({ nsfwLevel: 8 });
    await ruled('minorQueueAccept', 8);
    await ruled('clearMinor', 8);
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: true,
    });
    expect(await image()).toEqual({ minor: true, needsReview: 'minor' });
  });

  it('never replaces a review another queue set', async () => {
    await seed({ nsfwLevel: 8, needsReview: 'poi' });
    await ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER });
    expect(await image()).toEqual({ minor: true, needsReview: 'poi' });
  });

  // Only an image the owner's flag sent to the queue spends a slot of their daily queue budget.
  it('does not count as queueing an image already in the minor queue', async () => {
    await seed({ nsfwLevel: 8, needsReview: 'minor' });
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: false,
    });
    expect(await image()).toEqual({ minor: true, needsReview: 'minor' });
    expect(await log()).toEqual([
      { userId: OWNER, activity: 'minor:true', details: { by: 'owner', queued: false } },
    ]);
  });
});

describe('owner requests a review of the minor flag', () => {
  beforeEach(() => seed({ minor: true }));

  it('sends the image to the minor queue and leaves the flag on', async () => {
    expect(await getOwnerMinorReviewState({ imageId: IMAGE, userId: OWNER })).toEqual({
      canRequest: true,
    });
    await requestImageMinorReview({ imageId: IMAGE, userId: OWNER });
    expect(await image()).toEqual({ minor: true, needsReview: 'minor' });
    expect(await log()).toEqual([
      { userId: OWNER, activity: 'requestMinorReview', details: { by: 'owner', queued: true } },
    ]);
  });

  it('refuses a user who does not own the image', async () => {
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OTHER }))).toBe(
      'BAD_REQUEST'
    );
    expect(await getOwnerMinorReviewState({ imageId: IMAGE, userId: OTHER })).toEqual({
      canRequest: false,
    });
    expect(await image()).toEqual({ minor: true, needsReview: null });
  });

  it('allows one open request per image', async () => {
    await requestImageMinorReview({ imageId: IMAGE, userId: OWNER });
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
    expect((await log()).length).toBe(1);
  });

  it('refuses an image the scan has not rated yet', async () => {
    await seed({ minor: true, nsfwLevel: 0, ingestion: 'Pending' });
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
    expect((await image()).needsReview).toBe(null);
  });

  it('refuses an image that is not flagged', async () => {
    await seed({ minor: false });
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
  });

  it('refuses a blocked image', async () => {
    await seed({ minor: true, blockedFor: 'Moderated' });
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
    expect((await image()).needsReview).toBe(null);
  });

  it('waits 7 days after a moderator kept the flag', async () => {
    const kept = (daysAgo: number) =>
      holder.db.exec(`DELETE FROM "ModActivity";
        INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", "createdAt")
        VALUES (5, 'image', 'minorQueueAccept', ${IMAGE}, now() - interval '${daysAgo} days')`);
    await kept(6);
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
    await kept(8);
    await expect(requestImageMinorReview({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      requested: true,
    });
  });

  // A moderator setting the flag is a ruling too, whichever moderator door logged it (the main app's
  // toggle and the moderator app's bulk set both write `minor:true` with no `details.by`).
  it('waits 7 days after a moderator set the flag', async () => {
    const flagged = (daysAgo: number) =>
      holder.db.exec(`DELETE FROM "ModActivity";
        INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", "createdAt")
        VALUES (5, 'image', 'minor:true', ${IMAGE}, now() - interval '${daysAgo} days')`);
    await flagged(6);
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
    await flagged(8);
    await expect(requestImageMinorReview({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      requested: true,
    });
  });
});

// Policy: a moderator's clear also blocks a re-request for 7 days.
describe('owner review request after a moderator ruling', () => {
  it('refuses flag-then-request within 7 days of a moderator clearing the flag', async () => {
    await seed({ nsfwLevel: 8 });
    await holder.db.exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId",
      "createdAt") VALUES (5, 'image', 'clearMinor', ${IMAGE}, now() - interval '2 days')`);
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: false,
    });
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
    expect(await image()).toEqual({ minor: true, needsReview: null });
  });
});

// Policy: the owner side treats an image withheld from moderators exactly like any other: the same
// writes (it is queued too; the queue withholds its media from a moderator without the grant), so
// every read the owner has (needsReview, canRequest, the response, the budget) is the same.
describe('a withheld image, as its owner sees it', () => {
  /** Everything the owner can read about the image and their budget, after `act`. */
  const seen = async (act: () => Promise<unknown>) => {
    const before = await getOwnerMinorReviewState({ imageId: IMAGE, userId: OWNER });
    const response = await act();
    const after = await getOwnerMinorReviewState({ imageId: IMAGE, userId: OWNER });
    await holder.db.exec(`UPDATE "ModActivity" SET "createdAt" = now() - interval '8 days'`);
    const afterCooldown = await getOwnerMinorReviewState({ imageId: IMAGE, userId: OWNER });
    return { before, response, after, afterCooldown, image: await image(), log: await log() };
  };
  const both = async (cols: Record<string, number | boolean>, act: () => Promise<unknown>) => {
    await seed(cols);
    const clean = await seen(act);
    await seed(cols);
    await holder.db.exec(withholdImageSql(IMAGE));
    return { clean, withheld: await seen(act) };
  };

  it('a review request: identical, and both queue', async () => {
    const { clean, withheld } = await both({ minor: true }, () =>
      requestImageMinorReview({ imageId: IMAGE, userId: OWNER })
    );
    expect(clean.image).toEqual({ minor: true, needsReview: 'minor' });
    expect(withheld).toEqual(clean);
  });

  it('a flag on an R image: identical, and both queue', async () => {
    const { clean, withheld } = await both({ nsfwLevel: 8 }, () =>
      ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })
    );
    expect(clean.response).toEqual({ flagged: true, queued: true });
    expect(clean.image).toEqual({ minor: true, needsReview: 'minor' });
    expect(withheld).toEqual(clean);
  });

  it("counts toward the owner's daily cap like a clean image", async () => {
    await seed({ minor: true });
    await holder.db.exec(withholdImageSql(IMAGE));
    await ownerLogged(queuedRows('requestMinorReview', 4));
    await expect(requestImageMinorReview({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      requested: true,
    });
    await holder.db.exec(`INSERT INTO "Image" (id, url, "userId", minor, "nsfwLevel")
      VALUES (2, 'https://example.com/b.jpeg', ${OWNER}, TRUE, 1)`);
    expect(await code(requestImageMinorReview({ imageId: 2, userId: OWNER }))).toBe('BAD_REQUEST');
  });
});

// Policy: flags that queue and review requests share one daily queue budget (the review-request
// cap). Once it is spent a flag still sets, but nothing more from this owner enters the queue.
describe("an owner's daily minor-queue budget", () => {
  const LIMIT = getUsageLimitDef('images.minor-review-requests').base;
  // Mixed on purpose: review requests and queued flags both count against the one budget.
  const spent = [...queuedRows('requestMinorReview', 3), ...queuedRows('minor:true', LIMIT - 3)];

  it('logs whether a flag queued the image, so the budget can count it', async () => {
    await seed({ nsfwLevel: 8 });
    await ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER });
    expect(await log()).toEqual([
      { userId: OWNER, activity: 'minor:true', details: { by: 'owner', queued: true } },
    ]);
  });

  it('still sets a flag once spent, without queueing the image', async () => {
    await seed({ nsfwLevel: 8 });
    await ownerLogged(spent);
    expect(spent).toHaveLength(LIMIT);
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: false,
    });
    expect(await image()).toEqual({ minor: true, needsReview: null });
  });

  it('refuses a review request once spent, flags that queued included', async () => {
    await seed({ minor: true });
    await ownerLogged(spent);
    expect(await getOwnerMinorReviewState({ imageId: IMAGE, userId: OWNER })).toEqual({
      canRequest: false,
      freeLimitReached: LIMIT,
    });
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
  });

  // The budget is the acting owner's, read from ModActivity."userId" (the actor), never joined
  // through whose image a row is on.
  it("counts only this owner's own rows, not another user's", async () => {
    await seed({ nsfwLevel: 8 });
    await ownerLogged(spent, OTHER);
    expect(await code(ownerFlagImageMinor({ imageId: IMAGE, userId: OTHER }))).toBe('NOT_FOUND');
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: true,
    });
    const own = await holder.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ModActivity" WHERE "userId" = ${OWNER}`
    );
    expect(own.rows[0].n).toBe(1);
  });

  it('counts only what queued, and only the last day', async () => {
    await seed({ nsfwLevel: 8 });
    await ownerLogged([
      ...queuedRows('requestMinorReview', LIMIT - 1),
      { activity: 'minor:true', queued: false },
      { activity: 'minor:true', queued: false },
    ]);
    await holder.db.exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId",
      details, "createdAt") VALUES (${OWNER}, 'image', 'requestMinorReview', 2000,
      '{"by":"owner","queued":true}', now() - interval '25 hours')`);
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: true,
    });
  });
});

// Policy: the cooldown holds whichever door a moderator's ruling on the flag came through. A
// restore out of another queue, or a row the owner wrote, never starts it.
describe('the cooldown after a moderator ruling, by door', () => {
  const logged = (activity: string, details: string | null, userId = 5) =>
    holder.db
      .exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details)
      VALUES (${userId}, 'image', '${activity}', ${IMAGE}, ${
      details === null ? 'NULL' : `'${details}'`
    })`);
  const request = () => code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }));

  it.each([
    ['the minor queue keeping it', 'minorQueueAccept', null],
    ['the minor queue clearing it', 'clearMinor', null],
    ["a moderator's own minor:false", 'minor:false', null],
    ['an unblock out of the minor queue', 'review', '{"queue":"minor"}'],
  ])('starts on %s', async (_door, activity, details) => {
    await seed({ minor: true });
    await logged(activity, details);
    expect(await request()).toBe('BAD_REQUEST');
  });

  it.each([
    ['a restore out of another queue', 'review', null, 5],
    ['a restore tagged with another queue', 'review', '{"queue":"poi"}', 5],
    ['a minor:false the owner wrote', 'minor:false', '{"by":"owner"}', OWNER],
  ])('does not start on %s', async (_door, activity, details, userId) => {
    await seed({ minor: true });
    await logged(activity, details, userId);
    expect(await request()).toBe('ok');
  });
});

// The writer side of the unblock door: the cooldown sees an unblock only through the detail the
// unblock writes, so a drift in how it splits the minor queue's rows off must fail here.
describe('an unblock out of the minor queue, end to end', () => {
  const OTHER_QUEUE_IMAGE = 2;
  // Only the unblock's own UPDATE, its CSAM re-read, its ModActivity rows and its rescan of an
  // unrated image reach the database: the other follow-ups read tables this schema lacks.
  beforeAll(() =>
    holder.db.exec(`
      ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS "scanJobs" jsonb;
      CREATE TABLE IF NOT EXISTS "TagsOnImageDetails" ("imageId" int);
      DO $$ BEGIN CREATE DOMAIN "JobQueueType" AS text;
        EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE TABLE IF NOT EXISTS "JobQueue" (type text, "entityType" "EntityType", "entityId" int);
    `)
  );
  // As /api/mod/restore-images calls it: the moderator for the minor ruling only.
  const unblock = async (
    ids: number[],
    removeMinorFlag?: boolean,
    executes = /INSERT INTO "(ModActivity|JobQueue)"/
  ) => {
    const raw = pgliteRaw(holder.db);
    const sql = (strings: TemplateStringsArray) => strings.join('');
    dbMock.dbWrite.$queryRaw.mockImplementation(((s: TemplateStringsArray, ...v: unknown[]) =>
      /UPDATE "Image" (i\s+)?SET|SELECT id FROM "Image"/.test(sql(s))
        ? raw.queryRaw(s, ...v)
        : Promise.resolve([])) as never);
    dbMock.dbWrite.$executeRaw.mockImplementation(((s: TemplateStringsArray, ...v: unknown[]) =>
      executes.test(sql(s)) ? raw.executeRaw(s, ...v) : Promise.resolve(0)) as never);
    try {
      await handleUnblockImages({
        ids,
        minorRulingModeratorId: 5,
        csamReview: false,
        removeMinorFlag,
      });
    } finally {
      dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
      dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
    }
  };

  it('logs a minor-queue restore as a ruling, a restore from another queue not at all, and the owner then waits', async () => {
    await holder.db.exec(`
      DELETE FROM "Image"; DELETE FROM "ModActivity";
      INSERT INTO "Image" (id, url, "userId", "nsfwLevel", minor, "needsReview")
      VALUES (${IMAGE}, 'https://example.com/a.jpeg', ${OWNER}, 1, true, 'minor'),
        (${OTHER_QUEUE_IMAGE}, 'https://example.com/b.jpeg', ${OWNER}, 1, false, 'poi');
    `);
    dbMock.dbRead.image.findMany.mockResolvedValue(
      (
        [
          [IMAGE, 'minor'],
          [OTHER_QUEUE_IMAGE, 'poi'],
        ] as const
      ).map(([id, needsReview]) => ({
        id,
        userId: OWNER,
        pHash: null,
        postId: null,
        nsfwLevel: 1,
        blockedFor: null,
        needsReview,
      })) as never
    );

    await unblock([IMAGE, OTHER_QUEUE_IMAGE]);

    const { rows } = await holder.db.query<{
      entityId: number;
      activity: string;
      details: unknown;
    }>(
      `SELECT "entityId", activity, details FROM "ModActivity" WHERE "userId" = 5 ORDER BY "entityId", activity`
    );
    expect(rows).toEqual([
      { entityId: IMAGE, activity: 'minorQueueAccept', details: { minor: true } },
      { entityId: IMAGE, activity: 'review', details: { queue: 'minor' } },
    ]);
    expect(await image()).toEqual({ minor: true, needsReview: null });
    expect(await code(requestImageMinorReview({ imageId: IMAGE, userId: OWNER }))).toBe(
      'BAD_REQUEST'
    );
  });

  it('leaves an R image the owner flagged minor to an explicit clear, never a plain unblock', async () => {
    await holder.db.exec(`
      DELETE FROM "Image"; DELETE FROM "ModActivity";
      INSERT INTO "Image" (id, url, "userId", "nsfwLevel", minor, "needsReview")
      VALUES (${IMAGE}, 'https://example.com/a.jpeg', ${OWNER}, 4, true, 'minor');
      INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details)
      VALUES (${OWNER}, 'image', 'minor:true', ${IMAGE}, '{"by":"owner","queued":true}');
    `);
    dbMock.dbRead.image.findMany.mockResolvedValue([
      {
        id: IMAGE,
        userId: OWNER,
        pHash: null,
        postId: null,
        nsfwLevel: 4,
        blockedFor: null,
        needsReview: 'minor',
      },
    ] as never);

    await unblock([IMAGE]);
    expect(await image()).toEqual({ minor: true, needsReview: 'minor' });
    await unblock([IMAGE], true);
    expect(await image()).toEqual({ minor: false, needsReview: null });
    // The clear releases the owner's flag, as Mod Studio's does: once a model sync sets `minor`
    // again, neither a model lift nor a plain unblock reads the owner's flag as standing.
    expect((await log()).find((row) => row.activity === 'clearMinor')).toMatchObject({
      userId: 5,
      details: { minor: false },
    });
    await holder.db.exec(`UPDATE "Image" SET minor = TRUE WHERE id = ${IMAGE}`);
    const { rows } = await holder.db.query<{ owner: boolean; lift: boolean }>(
      `SELECT ${ownerSelfFlagHeldSql('i')} AS owner, ${minorFlagHeldOnLiftSql('i')} AS lift
       FROM "Image" i WHERE id = ${IMAGE}`
    );
    expect(rows[0]).toEqual({ owner: false, lift: false });
  });

  const unblockMinorQueue = async (cols: { nsfwLevel: number; minor: boolean }) => {
    await holder.db.exec(`
      DELETE FROM "Image"; DELETE FROM "ModActivity"; DELETE FROM "JobQueue";
      INSERT INTO "Image" (id, url, "userId", "nsfwLevel", minor, "needsReview")
      VALUES (${IMAGE}, 'https://example.com/a.jpeg', ${OWNER}, ${cols.nsfwLevel}, ${cols.minor}, 'minor');
    `);
    dbMock.dbRead.image.findMany.mockResolvedValue([
      {
        id: IMAGE,
        userId: OWNER,
        pHash: null,
        postId: null,
        blockedFor: null,
        needsReview: 'minor',
        ...cols,
      },
    ] as never);
  };

  describe("the owner's review request it answers", () => {
    const requested = (minutesAgo: number) =>
      holder.db
        .exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details, "createdAt")
        VALUES (${OWNER}, 'image', 'requestMinorReview', ${IMAGE}, '{"by":"owner"}', now() - interval '${minutesAgo} minutes')`);
    // setup.ts's client stub, which fails any test that reaches it, answers sends here instead.
    const sent: { userId: number; type: string; details: object }[] = [];
    const send = vi.mocked(notifications.createNotification);
    const stub = send.getMockImplementation();
    const ownerNotices = () => sent;
    beforeEach(() => {
      sent.length = 0;
      send.mockImplementation(async (input) => void sent.push(input as (typeof sent)[number]));
    });
    afterEach(() => send.mockImplementation(stub!));

    it('tells the owner a kept flag was kept, as the moderator app does', async () => {
      await unblockMinorQueue({ nsfwLevel: 1, minor: true });
      await requested(60);
      await unblock([IMAGE]);
      expect(ownerNotices()).toEqual([
        expect.objectContaining({
          userId: OWNER,
          type: 'image-minor-flag-kept',
          details: expect.objectContaining({ imageId: IMAGE }),
        }),
      ]);
      expect(ownerNotices()[0].details).not.toHaveProperty('url');
    });

    it('tells the owner a cleared flag was removed', async () => {
      await unblockMinorQueue({ nsfwLevel: 4, minor: true });
      await requested(60);
      await unblock([IMAGE]);
      expect(await image()).toEqual({ minor: false, needsReview: null });
      // R: civitai.com will not show it, so the notice links to .red.
      expect(ownerNotices()).toEqual([
        expect.objectContaining({
          type: 'image-minor-flag-removed',
          details: expect.objectContaining({ url: expect.stringMatching(/\/images\/1$/) }),
        }),
      ]);
    });

    it('says nothing when no request is open: none, or one a ruling already answered', async () => {
      await unblockMinorQueue({ nsfwLevel: 1, minor: true });
      await unblock([IMAGE]);
      await unblockMinorQueue({ nsfwLevel: 1, minor: true });
      await requested(60);
      await holder.db
        .exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details, "createdAt")
        VALUES (5, 'image', 'minorQueueAccept', ${IMAGE}, '{"minor":true}', now() - interval '30 minutes')`);
      await unblock([IMAGE]);
      expect(ownerNotices()).toEqual([]);
    });

    it('says nothing when the flag was already off and stays off, even with a request open', async () => {
      await unblockMinorQueue({ nsfwLevel: 1, minor: false });
      await requested(60);
      await unblock([IMAGE], true);
      expect(await image()).toEqual({ minor: false, needsReview: null });
      expect(ownerNotices()).toEqual([]);
    });
  });

  it('logs a kept ruling, not a clear, when the flag was off and the restore leaves it off', async () => {
    await unblockMinorQueue({ nsfwLevel: 1, minor: false });
    await unblock([IMAGE], true);
    expect(await image()).toEqual({ minor: false, needsReview: null });
    expect((await log()).map(({ activity, details }) => ({ activity, details }))).toEqual([
      { activity: 'review', details: { queue: 'minor' } },
      { activity: 'minorQueueAccept', details: { minor: false } },
    ]);
  });

  // The restore's own review row is written with its UPDATE, before the rescan reads the log: it
  // must not read as an earlier moderator review, or an untagged image stays unrated forever.
  it('still sends an untagged image it restores to the scanner', async () => {
    await unblockMinorQueue({ nsfwLevel: 0, minor: true });
    await unblock([IMAGE]);
    const { rows } = await holder.db.query<{ ingestion: string; queued: boolean }>(
      `SELECT ingestion, EXISTS (SELECT 1 FROM "JobQueue" WHERE "entityId" = ${IMAGE}) AS queued
       FROM "Image" WHERE id = ${IMAGE}`
    );
    expect(rows[0]).toEqual({ ingestion: 'Rescan', queued: true });
  });

  // A review row licenses retracting a later block that inherits an old purge-queue row's clock
  // (remove-blocked-images), so the restore drops that row in the statement that writes the review.
  // `unblock` does not route the follow-up drop to the database, so only the in-statement one passes.
  it('drops the purge-queue row with the review row, not after it', async () => {
    await unblockMinorQueue({ nsfwLevel: 1, minor: true });
    await holder.db.exec(`INSERT INTO "JobQueue" (type, "entityType", "entityId")
      VALUES ('BlockedImageDelete', 'Image', ${IMAGE})`);
    await unblock([IMAGE]);
    expect(
      (await holder.db.query(`SELECT type FROM "JobQueue" WHERE "entityId" = ${IMAGE}`)).rows
    ).toEqual([]);
  });

  // The in-statement drop is keyed on the review rows, which only restored rows get. Keyed on the
  // input ids or on every written row, it would drop the purge-queue row of an image the restore
  // keeps blocked. Only ModActivity inserts reach the database here, so the follow-up that re-queues
  // a kept row cannot put it back and hide that.
  it('keeps the purge-queue row of an image the restore leaves blocked', async () => {
    const KEPT_IMAGE = 3;
    const DELETED_OWNER = 101;
    await holder.db.exec(`
      DELETE FROM "Image"; DELETE FROM "ModActivity"; DELETE FROM "JobQueue";
      INSERT INTO "User" (id, "deletedAt") VALUES (${DELETED_OWNER}, now()) ON CONFLICT (id) DO NOTHING;
      INSERT INTO "Image" (id, url, "userId", "nsfwLevel", minor, "needsReview")
      VALUES (${IMAGE}, 'https://example.com/a.jpeg', ${OWNER}, 1, true, 'minor'),
        (${KEPT_IMAGE}, 'https://example.com/c.jpeg', ${DELETED_OWNER}, 1, true, 'minor');
      INSERT INTO "JobQueue" (type, "entityType", "entityId")
      VALUES ('BlockedImageDelete', 'Image', ${IMAGE}), ('BlockedImageDelete', 'Image', ${KEPT_IMAGE});
    `);
    dbMock.dbRead.image.findMany.mockResolvedValue(
      (
        [
          [IMAGE, OWNER],
          [KEPT_IMAGE, DELETED_OWNER],
        ] as const
      ).map(([id, userId]) => ({
        id,
        userId,
        pHash: null,
        postId: null,
        nsfwLevel: 1,
        blockedFor: null,
        needsReview: 'minor',
      })) as never
    );

    await unblock([IMAGE, KEPT_IMAGE], undefined, /INSERT INTO "ModActivity"/);

    expect(
      (await holder.db.query(`SELECT "entityId" FROM "JobQueue" ORDER BY "entityId"`)).rows
    ).toEqual([{ entityId: KEPT_IMAGE }]);
  });

  it('does not rescan an untagged image a moderator reviewed before (control)', async () => {
    await unblockMinorQueue({ nsfwLevel: 0, minor: true });
    await holder.db.exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId")
      VALUES (7, 'image', 'review', ${IMAGE})`);
    await unblock([IMAGE]);
    expect(
      (await holder.db.query(`SELECT ingestion FROM "Image" WHERE id = ${IMAGE}`)).rows[0]
    ).toEqual({ ingestion: 'Scanned' });
  });

  // Decision: the restore and its minor-queue ruling row commit together, like the toggle below. A
  // ruling row landing after an owner's newer flag would start a cooldown, and keep the flag through
  // a model lift, on a flag no moderator saw. Do not move the row back to a write after the restore.
  it('leaves the image in the minor queue when its ruling row cannot be written', async () => {
    await holder.db.exec(`
      DELETE FROM "Image"; DELETE FROM "ModActivity";
      INSERT INTO "Image" (id, url, "userId", "nsfwLevel", minor, "needsReview")
      VALUES (${IMAGE}, 'https://example.com/a.jpeg', ${OWNER}, 1, true, 'minor');
      CREATE OR REPLACE FUNCTION refuse_mod_activity() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'mod activity refused'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_mod_activity BEFORE INSERT ON "ModActivity"
        FOR EACH ROW EXECUTE FUNCTION refuse_mod_activity();
    `);
    dbMock.dbRead.image.findMany.mockResolvedValue([
      {
        id: IMAGE,
        userId: OWNER,
        pHash: null,
        postId: null,
        nsfwLevel: 1,
        blockedFor: null,
        needsReview: 'minor',
      },
    ] as never);
    try {
      await expect(unblock([IMAGE])).rejects.toThrow('mod activity refused');
    } finally {
      await holder.db.exec(`DROP TRIGGER IF EXISTS refuse_mod_activity ON "ModActivity";`);
    }
    expect(await image()).toEqual({ minor: true, needsReview: 'minor' });
    expect(await log()).toEqual([]);
  });
});

describe("a moderator's minor toggle in the main app", () => {
  it('logs the clear as a ruling, so the owner cannot send the image straight back', async () => {
    await seed({ nsfwLevel: 8, minor: true });
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ minor: true } as never);
    await toggleImageFlag({ id: IMAGE, flag: 'minor', csamReview: false, moderatorId: 5 });
    expect(await log()).toEqual([{ userId: 5, activity: 'minor:false', details: null }]);
    expect((await image()).minor).toBe(false);

    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: false,
    });
  });
});

// Decision: the toggle's flag and its ModActivity row commit together. Release and the cooldown read
// the row, and the toggle flips whatever is stored, so a flag written without its row would be
// flipped back by the moderator's retry. Do not move the row back to a write after the flag.
describe("a moderator's minor toggle writes the flag and its ruling together", () => {
  const refuseActivity = (on: boolean) =>
    holder.db.exec(
      on
        ? `CREATE OR REPLACE FUNCTION refuse_mod_activity() RETURNS trigger AS $$
             BEGIN RAISE EXCEPTION 'mod activity refused'; END $$ LANGUAGE plpgsql;
           CREATE TRIGGER refuse_mod_activity BEFORE INSERT ON "ModActivity"
             FOR EACH ROW EXECUTE FUNCTION refuse_mod_activity();`
        : `DROP TRIGGER IF EXISTS refuse_mod_activity ON "ModActivity";`
    );
  const toggle = () =>
    toggleImageFlag({ id: IMAGE, flag: 'minor', csamReview: false, moderatorId: 5 });

  it('leaves the flag as it was when its ruling row cannot be written', async () => {
    await seed({ nsfwLevel: 8, minor: true });
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ minor: true } as never);
    await refuseActivity(true);
    try {
      await expect(toggle()).rejects.toThrow('mod activity refused');
    } finally {
      await refuseActivity(false);
    }
    expect((await image()).minor).toBe(true);
    expect(await log()).toEqual([]);
  });

  it('clears the flag on the retry instead of flipping it back', async () => {
    await seed({ nsfwLevel: 8, minor: true });
    dbMock.dbWrite.image.findUnique.mockImplementation((async () => ({
      minor: (await image()).minor,
    })) as never);
    await refuseActivity(true);
    try {
      await toggle().catch(() => undefined);
    } finally {
      await refuseActivity(false);
    }
    await toggle();
    expect((await image()).minor).toBe(false);
    expect(await log()).toEqual([{ userId: 5, activity: 'minor:false', details: null }]);
  });
});

// Mod Studio clears a flag through /api/mod/update-image-flag, which writes this row with the flag
// (or Mod Studio writes it itself against an older main app): the moderator as userId, `minor:false`,
// no details. That row must release an owner's flag; the cooldown half is "a moderator's own
// minor:false" above.
describe("Mod Studio's minor:false row", () => {
  const held = async () =>
    (
      await holder.db.query<{ held: boolean }>(
        `SELECT ${ownerSelfFlagHeldSql('i')} AS held FROM "Image" i WHERE id = ${IMAGE}`
      )
    ).rows[0].held;

  it("releases the owner's flag", async () => {
    await seed({ nsfwLevel: 1 });
    await ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER });
    expect(await held()).toBe(true);
    await holder.db.exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId")
      VALUES (5, 'image', 'minor:false', ${IMAGE})`);
    expect(await held()).toBe(false);
  });
});

// Policy: a minor flag on an R+ image restricts it whether or not it is queued, so every minor write,
// the owner's or a moderator's, leaves the shared caches at once through one helper
// (afterImagesFlagWritten). Each step runs whatever another does.
describe('the steps after a minor write', () => {
  type Call = unknown[];
  const sqlOf = ([q]: Call) =>
    Array.isArray(q) ? q.join('?') : (q as Prisma.Sql | undefined)?.sql ?? '';
  const calls = (mock: { mock: { calls: Call[] } }, re: RegExp) =>
    mock.mock.calls.filter((c) => re.test(sqlOf(c))).length;
  /** The home-block eviction's lookup of the collections holding the image: it ran. */
  const homeBlockLookups = () => calls(dbMock.dbRead.$queryRaw, /"Collection"/);
  /** bustCachesForPosts' read of the image's post, which leads to the model-gallery and showcase busts. */
  const postBusts = () => calls(dbMock.dbWrite.$queryRaw, /FROM "Post" p/);
  const ran = () => ({
    metadata: metadataRefresh.mock.calls.length,
    post: postBusts(),
    homeBlocks: homeBlockLookups() > 0,
  });
  const ALL = { metadata: 1, post: 1, homeBlocks: true };

  beforeEach(() => {
    metadataRefresh.mockClear();
    dbMock.dbRead.$queryRaw.mockClear();
    dbMock.dbWrite.$queryRaw.mockClear();
  });

  it('runs every step on an owner flag that queues', async () => {
    await seed({ nsfwLevel: 8, postId: 7 });
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: true,
    });
    expect(ran()).toEqual(ALL);
  });

  it('runs every step on an owner flag that does not queue (cooldown)', async () => {
    await seed({ nsfwLevel: 8, postId: 7 });
    await holder.db.exec(`INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId")
      VALUES (5, 'image', 'clearMinor', ${IMAGE})`);
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: false,
    });
    expect(ran()).toEqual(ALL);
  });

  it('runs every step on an owner review request', async () => {
    await seed({ minor: true, postId: 7 });
    await requestImageMinorReview({ imageId: IMAGE, userId: OWNER });
    expect(ran()).toEqual(ALL);
  });

  it('runs none on an owner flag that changed nothing', async () => {
    await seed({ nsfwLevel: 8, minor: true, postId: 7 });
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: false,
      queued: false,
    });
    expect(ran()).toEqual({ metadata: 0, post: 0, homeBlocks: false });
  });

  it("runs every step on a moderator's minor toggle, as on the owner's", async () => {
    await seed({ nsfwLevel: 8, postId: 7 });
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ minor: false } as never);
    await toggleImageFlag({ id: IMAGE, flag: 'minor', csamReview: false, moderatorId: 5 });
    expect((await image()).minor).toBe(true);
    expect(ran()).toEqual(ALL);
  });

  it('keeps the flag, answers, and runs the other steps when one fails', async () => {
    metadataRefresh.mockRejectedValueOnce(new Error('redis down'));
    await seed({ nsfwLevel: 8, postId: 7 });
    await expect(ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER })).resolves.toEqual({
      flagged: true,
      queued: true,
    });
    expect(await image()).toEqual({ minor: true, needsReview: 'minor' });
    expect(ran()).toEqual(ALL);
  });
});

// Policy: an owner's writes take turns on a per-owner lock, so two at once cannot both read the last
// free slot of the queue budget. PGlite runs one statement at a time, so a race cannot be staged
// here; this pins that the lock is taken, in its own statement, before the write, on one transaction.
describe("an owner's writes take turns on the budget", () => {
  it('takes the owner lock before the write, in the same transaction', async () => {
    await seed({ nsfwLevel: 8 });
    const onTx: string[] = [];
    const text = (q: unknown) => (Array.isArray(q) ? q.join('?') : '');
    const tx = {
      $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => {
        if (text(q).includes('pg_advisory_xact_lock')) onTx.push(`lock ${v.join(',')}`);
        return dbMock.dbWrite.$executeRaw(q, ...v);
      },
      $queryRaw: (q: TemplateStringsArray, ...v: unknown[]) => {
        if (text(q).includes('WITH written')) onTx.push('write');
        return dbMock.dbWrite.$queryRaw(q, ...v);
      },
    };
    dbMock.dbWrite.$transaction.mockImplementationOnce((async (cb: (t: typeof tx) => unknown) =>
      cb(tx)) as never);
    await ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER });
    expect(onTx).toEqual([`lock ${0x4f4d0001},${OWNER}`, 'write']);
  });

  it("stamps the owner's row when it is written, not when the transaction began", async () => {
    await seed({ nsfwLevel: 8 });
    let began = '';
    const tx = {
      // A lock wait: the transaction began, then time passed before the write.
      $executeRaw: async () => {
        await holder.db.exec('BEGIN');
        const { rows } = await holder.db.query<{ t: string }>('SELECT now()::timestamp::text AS t');
        began = rows[0].t;
        await holder.db.exec('SELECT pg_sleep(0.3)');
        return 0;
      },
      $queryRaw: dbMock.dbWrite.$queryRaw,
    };
    dbMock.dbWrite.$transaction.mockImplementationOnce((async (cb: (t: typeof tx) => unknown) => {
      try {
        return await cb(tx);
      } finally {
        await holder.db.exec('COMMIT');
      }
    }) as never);
    await ownerFlagImageMinor({ imageId: IMAGE, userId: OWNER });
    const { rows } = await holder.db.query<{ waited: number }>(
      `SELECT extract(epoch FROM "createdAt" - $1::timestamp)::float AS waited FROM "ModActivity"`,
      [began]
    );
    expect(rows[0].waited).toBeGreaterThanOrEqual(0.25);
  });
});
