import { PGlite } from '@electric-sql/pglite';
import { TRPCError } from '@trpc/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { IMAGE_WRITE_TABLES_SQL, withholdImageSql } from '~/__tests__/pglite-image-writes';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

// Policy: an owner may flag their own image as showing a minor and ask a moderator to review the
// flag; only a moderator clears it. A flag on an image
// rated above PG-13 also sends it to the minor review queue (the minor = S0 rule).

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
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
      activity text, "entityId" int, details jsonb, "createdAt" timestamp NOT NULL DEFAULT now());`);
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
      { userId: OWNER, activity: 'minor:true', details: { by: 'owner' } },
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
      { userId: OWNER, activity: 'requestMinorReview', details: { by: 'owner' } },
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

  it('refuses an image on a child-safety path, and offers no button for it', async () => {
    await holder.db.exec(withholdImageSql(IMAGE));
    expect(await getOwnerMinorReviewState({ imageId: IMAGE, userId: OWNER })).toEqual({
      canRequest: false,
    });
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
});
