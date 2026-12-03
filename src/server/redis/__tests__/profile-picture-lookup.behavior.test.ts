import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';

let db: PGlite;

const queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const sql = Prisma.sql(strings, ...values);
  return (await db.query(sql.text, sql.values)).rows;
};

const { lookupProfilePictures, profilePictureCache } = await import('~/server/redis/caches');

const OWNER = 1;
const OTHER = 2;
const NO_PICTURE = 3;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, name text, url text NOT NULL, "nsfwLevel" int NOT NULL DEFAULT 1,
      hash text, "userId" int NOT NULL, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Pending',
      type text NOT NULL DEFAULT 'image', width int, height int, metadata jsonb, "needsReview" text,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false, "scanJobs" jsonb,
      "modelRestricted" boolean NOT NULL DEFAULT false, "blockedFor" text
    );
    CREATE TABLE "User" (id int PRIMARY KEY, "profilePictureId" int);
  `);
});
afterAll(() => db.close());
beforeEach(async () => {
  dbMock.dbRead.$queryRaw.mockImplementation(queryRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(queryRaw as never);
  await db.exec(`
    TRUNCATE "Image", "User";
    INSERT INTO "Image" (id, url, "userId", ingestion) VALUES
      (10, 'owner-avatar', ${OWNER}, 'Scanned'),
      (20, 'other-avatar', ${OTHER}, 'Scanned');
    INSERT INTO "User" (id, "profilePictureId") VALUES
      (${OWNER}, 10), (${OTHER}, 20), (${NO_PICTURE}, NULL);
  `);
});

const setIngestion = (imageId: number, ingestion: string) =>
  db.query(`UPDATE "Image" SET ingestion = $1::"ImageIngestionStatus" WHERE id = $2`, [
    ingestion,
    imageId,
  ]);

describe('profile picture lookup', () => {
  it('returns the picture of a user whose avatar is not Blocked', async () => {
    const result = await lookupProfilePictures([OWNER, OTHER]);

    expect(result[OWNER]).toMatchObject({ id: 10, url: 'owner-avatar', userId: OWNER });
    expect(result[OTHER]).toMatchObject({ id: 20, url: 'other-avatar', userId: OTHER });
  });

  it('returns no picture for a user whose avatar is Blocked, as for a user with none', async () => {
    await setIngestion(10, 'Blocked');

    const result = await lookupProfilePictures([OWNER, OTHER, NO_PICTURE]);

    expect(result).not.toHaveProperty(String(OWNER));
    expect(result).not.toHaveProperty(String(NO_PICTURE));
    expect(result[OTHER]).toMatchObject({ id: 20 });
  });

  it.each([
    ['the Blocked level', `"nsfwLevel" = 32`],
    ['a block reason', `"blockedFor" = 'tos'`],
  ])('returns no picture for a Scanned avatar carrying %s', async (_, set) => {
    await db.exec(`UPDATE "Image" SET ${set} WHERE id = 10`);

    const result = await lookupProfilePictures([OWNER, OTHER]);

    expect(result).not.toHaveProperty(String(OWNER));
    expect(result[OTHER]).toMatchObject({ id: 20 });
  });

  it.each(['csam', 'minor'])(
    'returns no picture for a user whose avatar is held %s',
    async (hold) => {
      await db.query(`UPDATE "Image" SET "needsReview" = $1 WHERE id = 10`, [hold]);

      const result = await lookupProfilePictures([OWNER, OTHER]);

      expect(result).not.toHaveProperty(String(OWNER));
      expect(result[OTHER]).toMatchObject({ id: 20 });
    }
  );

  // 🔴 The cache is read for every viewer, so an avatar under any review hold is left out of it.
  it('returns no picture for a user whose avatar is held for any review', async () => {
    await db.query(`UPDATE "Image" SET "needsReview" = 'poi' WHERE id = 10`);
    const result = await lookupProfilePictures([OWNER, OTHER]);
    expect(result).not.toHaveProperty(String(OWNER));
    expect(result[OTHER]).toMatchObject({ id: 20 });
  });

  it.each(['Pending', 'Error'])(
    'returns no picture for a user whose avatar is %s, as for a user with none',
    async (state) => {
      await setIngestion(10, state);
      const result = await lookupProfilePictures([OWNER, OTHER], true);
      expect(result).not.toHaveProperty(String(OWNER));
      expect(result[OTHER]).toMatchObject({ id: 20 });
    }
  );

  it('returns a picture still pending its scan once a moderator has rated it', async () => {
    await setIngestion(10, 'Pending');
    await db.query(`UPDATE "Image" SET "nsfwLevelLocked" = true WHERE id = 10`);
    expect((await lookupProfilePictures([OWNER], true))[OWNER]).toMatchObject({ id: 10 });
  });
});

// An app still on the previous key version (moderator, feed-go) reads and fills it until it is
// released, so a clear here reaches that version too (REDIS_KEYS.CACHES.PROFILE_PICTURES_PREVIOUS).
describe('profile picture cache, previous key version', () => {
  it.each([
    ['refresh', () => profilePictureCache.refresh(OWNER), [OWNER]],
    ['bust', () => profilePictureCache.bust(OWNER), [OWNER]],
    ['bust of several users', () => profilePictureCache.bust([OWNER, OTHER]), [OWNER, OTHER]],
    ['update', () => profilePictureCache.update(OWNER, (current) => current), [OWNER]],
  ])('🔴 a %s also deletes the entry under the previous key version', async (_, clear, ids) => {
    redisMock.redis.del.mockClear();
    await clear();
    const deleted = redisMock.redis.del.mock.calls.flatMap(([keys]) => [keys].flat());
    expect(deleted).toEqual(
      expect.arrayContaining(
        ids.map((id) => `${REDIS_KEYS.CACHES.PROFILE_PICTURES_PREVIOUS}:${id}`)
      )
    );
  });
});

// An avatar is read by everyone: no server-owned metadata key leaves the lookup or the cache.
describe('profile picture lookup, rule keys', () => {
  it('strips server-owned metadata from the picture it caches', async () => {
    await db.query(`UPDATE "Image" SET metadata = $1::jsonb WHERE id = 10`, [
      JSON.stringify({
        width: 1,
        ruleId: 'rule-csam-1',
        ruleReason: 'csam hold',
        blockPublishedAppId: 7,
      }),
    ]);

    const result = await lookupProfilePictures([OWNER]);

    expect(result[OWNER]).toMatchObject({ id: 10, metadata: { width: 1 } });
    expect(JSON.stringify(result)).not.toMatch(/csam|ruleId|ruleReason|blockPublishedAppId/i);
  });

  it('strips an entry cached before the lookup stripped it', async () => {
    const raw = {
      id: 10,
      url: 'owner-avatar',
      userId: OWNER,
      ingestion: 'Scanned',
      nsfwLevel: 1,
      metadata: {
        width: 1,
        ruleId: 'rule-csam-1',
        ruleReason: 'csam hold',
        blockPublishedAppId: 7,
      },
    };
    redisMock.redis.packed.mGet.mockResolvedValueOnce([raw] as never);
    dbMock.dbRead.$queryRaw.mockClear();

    const result = await profilePictureCache.fetch([OWNER]);

    // Served from the cache, not looked up again.
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
    expect(result[OWNER]).toMatchObject({ id: 10, metadata: { width: 1 } });
    expect(JSON.stringify(result)).not.toMatch(/csam|ruleId|ruleReason|blockPublishedAppId/i);
  });
});
