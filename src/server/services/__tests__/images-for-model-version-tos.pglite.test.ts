import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * The version showcase query, run against PGlite: an image a moderator marked as a TOS violation
 * stays out of the showcase, while the clean image beside it in the same post is still served.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

const { getImagesForModelVersion } = await import('../image.service');

const OWNER = 10;
const VERSION = 100;
const POST = 1000;
const PG = 1;

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, "modelVersionId" int,
      "publishedAt" timestamp, availability text NOT NULL DEFAULT 'Public'
    );
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, index int NOT NULL DEFAULT 0,
      name text, url text NOT NULL DEFAULT '', "nsfwLevel" int NOT NULL, width int, height int,
      hash text, type text NOT NULL DEFAULT 'image', metadata jsonb, meta jsonb,
      "hideMeta" boolean NOT NULL DEFAULT false, minor boolean NOT NULL DEFAULT false,
      poi boolean NOT NULL DEFAULT false, "blockedFor" text, "needsReview" text,
      "acceptableMinor" boolean NOT NULL DEFAULT false,
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false, "scanJobs" jsonb,
      "modelRestricted" boolean NOT NULL DEFAULT false,
      "tosViolation" boolean NOT NULL DEFAULT false
    );
    INSERT INTO "Model" VALUES (1, ${OWNER});
    INSERT INTO "ModelVersion" VALUES (${VERSION}, 1);
    INSERT INTO "Post" VALUES (${POST}, ${OWNER}, ${VERSION}, now(), 'Public');
  `);
  // Integers typed as Prisma sends them: untyped, `unnest(ARRAY[$1])` would come back as text.
  const INT4_OID = 23;
  dbMock.dbRead.$queryRaw.mockImplementation((async (sql: Prisma.Sql) => {
    const paramTypes = sql.values.map((v) => (Number.isInteger(v) ? INT4_OID : 0));
    return (await db.query(sql.text, sql.values, { paramTypes })).rows;
  }) as never);
});
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`DELETE FROM "Image";`);
});

async function image(id: number, index: number, tosViolation: boolean) {
  await db.query(
    `INSERT INTO "Image" (id, "userId", "postId", index, "nsfwLevel", "tosViolation")
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, OWNER, POST, index, PG, tosViolation]
  );
}

describe('getImagesForModelVersion: tosViolation', () => {
  it('drops a TOS-violation image and keeps the clean one in the same post', async () => {
    await image(1, 0, true);
    await image(2, 1, false);

    const images = await getImagesForModelVersion({
      modelVersionIds: [VERSION],
      imagesPerVersion: 20,
    });

    expect(images.map((i) => i.id)).toEqual([2]);
  });
});

const XXX = 16;
const BLOCKED = 32;

async function imageAt(id: number, index: number, nsfwLevel: number) {
  await db.query(
    `INSERT INTO "Image" (id, "userId", "postId", index, "nsfwLevel")
     VALUES ($1, $2, $3, $4, $5)`,
    [id, OWNER, POST, index, nsfwLevel]
  );
}

const versionImageIds = async () =>
  (await getImagesForModelVersion({ modelVersionIds: [VERSION], imagesPerVersion: 20 })).map(
    (i) => i.id
  );

describe('getImagesForModelVersion with no browsing level', () => {
  it('serves an image at the highest browsable level (control)', async () => {
    await imageAt(1, 0, XXX);

    expect(await versionImageIds()).toEqual([1]);
  });

  it('leaves out an unrated image', async () => {
    await imageAt(1, 0, 0);
    await imageAt(2, 1, XXX);

    expect(await versionImageIds()).toEqual([2]);
  });

  it('leaves out an image rated Blocked even at a level past 32 bits', async () => {
    await imageAt(1, 0, BLOCKED);
    await imageAt(2, 1, XXX);

    const images = await getImagesForModelVersion({
      modelVersionIds: [VERSION],
      imagesPerVersion: 20,
      browsingLevel: 2 ** 32 + 63,
    });
    expect(images.map((i) => i.id)).toEqual([2]);
  });

  it('leaves out an image rated Blocked and keeps the one beside it', async () => {
    await imageAt(1, 0, BLOCKED);
    await imageAt(2, 1, XXX);

    expect(await versionImageIds()).toEqual([2]);
  });
});

describe('getImagesForModelVersion pending: images held for review', () => {
  const HELD_CSAM = 1;
  const HELD_MINOR = 2;
  const CLEAN = 3;
  beforeEach(async () => {
    await db.query(
      `INSERT INTO "Image" (id, "userId", "postId", index, "nsfwLevel", "needsReview") VALUES
         ($1, $4, $5, 0, $6, 'csam'), ($2, $4, $5, 1, $6, 'minor'), ($3, $4, $5, 2, $6, NULL)`,
      [HELD_CSAM, HELD_MINOR, CLEAN, OWNER, POST, PG]
    );
  });
  const pendingIds = async (
    user: { id: number; isModerator?: boolean },
    view: { ownerSeesHeld?: boolean; asModerator?: boolean }
  ) =>
    (
      await getImagesForModelVersion({
        modelVersionIds: [VERSION],
        imagesPerVersion: 20,
        pending: true,
        browsingLevel: PG,
        user: user as never,
        ...view,
      })
    )
      .map((i) => i.id)
      .sort();

  it('shows a moderator on a session a minor hold, never a csam hold', async () => {
    expect(await pendingIds({ id: 99, isModerator: true }, { asModerator: true })).toEqual([
      HELD_MINOR,
      CLEAN,
    ]);
  });

  it('shows a moderator on an app token no held image', async () => {
    expect(await pendingIds({ id: 99, isModerator: true }, {})).toEqual([CLEAN]);
  });

  it('shows the owner on a session both of their own held images', async () => {
    expect(await pendingIds({ id: OWNER }, { ownerSeesHeld: true })).toEqual([
      HELD_CSAM,
      HELD_MINOR,
      CLEAN,
    ]);
  });

  it('shows the owner on a scoped key or app token neither of their own held images', async () => {
    expect(await pendingIds({ id: OWNER }, {})).toEqual([CLEAN]);
  });

  // ownerMediaAllowed: a Blocked scan with no block reason withholds the owner's media, which the
  // owner's skip of the reviewed condition would otherwise let through; an exempt reason keeps it.
  it("leaves out the owner's own image with a Blocked scan and no block reason", async () => {
    const SCAN_BLOCKED = 4;
    const EXEMPT_HOLD = 5;
    await db.query(
      `INSERT INTO "Image" (id, "userId", "postId", index, "nsfwLevel", ingestion, "blockedFor") VALUES
         ($1, $3, $4, 3, $5, 'Blocked', NULL), ($2, $3, $4, 4, $5, 'Blocked', 'AiNotVerified')`,
      [SCAN_BLOCKED, EXEMPT_HOLD, OWNER, POST, PG]
    );

    expect(await pendingIds({ id: OWNER }, {})).toEqual([CLEAN, EXEMPT_HOLD]);
  });
});
