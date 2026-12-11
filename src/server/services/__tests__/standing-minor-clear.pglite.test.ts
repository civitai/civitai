import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  minorFlagHeldOnLiftSql,
  ownerSelfFlagHeldSql,
  standingMinorClearSql,
} from '@civitai/shared/minor-review-activity';

// PR #12002: only a moderator's ruling counts; a later kept ruling or the owner's own flag ends it.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const IMAGE = 1;
let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text,
      activity text, "entityId" int, details jsonb, "createdAt" timestamp NOT NULL);
    CREATE TABLE "Image" (id int PRIMARY KEY, minor boolean NOT NULL);
    INSERT INTO "Image" VALUES (${IMAGE}, TRUE);
  `);
});

beforeEach(async () => {
  await db.exec(`DELETE FROM "ModActivity"`);
});

async function log(
  activity: string,
  minutesAgo: number,
  details: object | null = null,
  entityType = 'image'
) {
  await db.query(
    `INSERT INTO "ModActivity" ("entityType", "entityId", activity, details, "createdAt")
     VALUES ($5, $1, $2, $3, now() - make_interval(mins => $4::int))`,
    [IMAGE, activity, details, minutesAgo, entityType]
  );
}

async function stands(imageId = IMAGE) {
  const { rows } = await db.query<{ stands: boolean }>(
    `SELECT ${standingMinorClearSql('img.id')} AS stands FROM (SELECT $1::int AS id) img`,
    [imageId]
  );
  return rows[0].stands;
}

describe('a standing not-a-minor ruling', () => {
  it.each([
    ['the minor queue clear', 'clearMinor', null],
    ["a moderator's own unflag", 'minor:false', null],
    ['a minor-queue accept that unflagged', 'minorQueueAccept', { minor: false }],
  ])('stands after %s', async (_, activity, details) => {
    await log(activity, 5, details);
    expect(await stands()).toBe(true);
    expect(await stands(IMAGE + 1)).toBe(false);
  });

  it("does not count an owner's own unflag", async () => {
    await log('minor:false', 5, { by: 'owner' });
    expect(await stands()).toBe(false);
  });

  it("does not count a clear logged on another entity type with the image's id", async () => {
    await log('clearMinor', 5, null, 'post');
    expect(await stands()).toBe(false);
  });

  it.each([
    ['a minor-queue accept that kept the flag', 'minorQueueAccept', { minor: true }],
    ["a moderator's own flag", 'minor:true', null],
    ["the owner's own flag", 'minor:true', { by: 'owner' }],
  ])('ends at a later %s', async (_, activity, details) => {
    await log('clearMinor', 10);
    await log(activity, 5, details);
    expect(await stands()).toBe(false);
  });

  it("is not ended by the owner's review request", async () => {
    await log('clearMinor', 10);
    await log('requestMinorReview', 5, { by: 'owner' });
    expect(await stands()).toBe(true);
  });

  it('ends at a kept ruling with the same timestamp, failing closed (civitai/civitai#12225)', async () => {
    await db.query(
      `INSERT INTO "ModActivity" ("entityType", "entityId", activity, details, "createdAt")
       VALUES ('image', $1, 'clearMinor', NULL, '2026-01-01T00:00:00Z'),
              ('image', $1, 'minor:true', NULL, '2026-01-01T00:00:00Z')`,
      [IMAGE]
    );
    expect(await stands()).toBe(false);
  });

  it('stands when the clear came after a kept ruling', async () => {
    await log('minor:true', 10);
    await log('clearMinor', 5);
    expect(await stands()).toBe(true);
  });
});

// Decision: a same-timestamp release does not end a hold, failing closed like the standing clear
// above (civitai/civitai#12225). "createdAt" keeps milliseconds, so an owner's flag and a release can
// tie; no writer logs both in one transaction, so none relies on the release winning. Keep it `>`.
describe('a held minor flag against a release with the same timestamp', () => {
  async function held() {
    const { rows } = await db.query<{ owner: boolean; lift: boolean }>(
      `SELECT ${ownerSelfFlagHeldSql('i')} AS owner, ${minorFlagHeldOnLiftSql('i')} AS lift
       FROM "Image" i WHERE i.id = $1`,
      [IMAGE]
    );
    return rows[0];
  }
  async function logAt(activity: string, at: string, details: object | null = null) {
    await db.query(
      `INSERT INTO "ModActivity" ("entityType", "entityId", activity, details, "createdAt")
       VALUES ('image', $1, $2, $3, $4)`,
      [IMAGE, activity, details, at]
    );
  }
  const AT = '2026-01-01T00:00:00Z';
  const LATER = '2026-01-01T00:00:01Z';

  it.each([
    ['the minor queue clear', 'clearMinor', null],
    ["a moderator's own unflag", 'minor:false', null],
  ])("keeps the owner's flag held at %s", async (_, release, details) => {
    await logAt('minor:true', AT, { by: 'owner' });
    await logAt(release, AT, details);
    expect(await held()).toEqual({ owner: true, lift: true });
  });

  it("keeps a moderator's kept ruling held on a lift", async () => {
    await logAt('minorQueueAccept', AT, { minor: true });
    await logAt('clearMinor', AT);
    expect(await held()).toEqual({ owner: false, lift: true });
  });

  it('releases both once the release is strictly later (control)', async () => {
    await logAt('minor:true', AT, { by: 'owner' });
    await logAt('minorQueueAccept', AT, { minor: true });
    await logAt('clearMinor', LATER);
    expect(await held()).toEqual({ owner: false, lift: false });
  });
});
