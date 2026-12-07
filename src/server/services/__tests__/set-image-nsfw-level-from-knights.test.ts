import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Caches from '~/server/redis/caches';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { NO_CONSENSUS_RERATE_REASON } from '@civitai/shared/new-order';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// The guard lives in the UPDATE's WHERE clause, so these run the service's real SQL on an in-process
// Postgres: a mocked client could not tell a guarded write from an unguarded one.

const holder = vi.hoisted(() => ({ pg: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.pg);
  return { kyselyRead: db, kyselyWrite: db };
});

vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return {
    ...actual,
    refreshThumbnailCache: vi.fn(() => Promise.resolve()),
    imageMetadataCache: { ...actual.imageMetadataCache, refresh: vi.fn(() => Promise.resolve()) },
  };
});

vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

vi.mock('~/env/server', () => ({
  env: new Proxy({ LOGGING: [] as string[] } as Record<string, unknown>, {
    get: (target, prop) => {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'string' && (prop.endsWith('_URL') || prop.endsWith('_ENDPOINT')))
        return 'https://test:test@localhost:5432/test';
      if (
        typeof prop === 'string' &&
        /(_CONCURRENCY|_LIMIT|_MS|_PORT|_TIMEOUT|_MAX|_SIZE|_COUNT)$/.test(prop)
      )
        return 1;
      return undefined;
    },
  }),
}));

vi.mock('~/server/search-index', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  imagesSearchIndex: { queueUpdate: vi.fn() },
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
}));
vi.mock('~/server/services/post.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  bustCachesForPosts: vi.fn(() => Promise.resolve()),
}));
vi.mock('~/server/games/new-order/utils', async (importOriginal) => {
  const reset = { reset: vi.fn(() => Promise.resolve()) };
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    poolCounters: {
      Knight: { a: [reset], b: [reset] },
      Templar: { a: [reset], b: [reset] },
    },
  };
});

const { revertRestrictedReviewUnhides, setImageNsfwLevelFromKnights, updateImageNsfwLevel } =
  await import('../image.service');
const { refreshThumbnailCache } = await import('~/server/redis/caches');
const { bustCachesForPosts } = await import('~/server/services/post.service');
const { clearKnightsSourcesConfigCache } = await import('~/server/services/knights/sources');
const { modelsSearchIndex } = await import('~/server/search-index/models.search-index');
const { collectionsSearchIndex } = await import('~/server/search-index/collections.search-index');
const { bountiesSearchIndex } = await import('~/server/search-index/bounties.search-index');

const IMAGE = 7301;
const OTHER_IMAGE = 7302;
const POST = 55;
const PLAYER = 4242;
const ITEM = 501;
const R = 4;
const PG13 = 2;

beforeAll(async () => {
  holder.pg = await PGlite.create();
  await holder.pg.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'NotFound', 'Rescan');
    CREATE TABLE "Image" (
      "id" integer PRIMARY KEY,
      "type" text NOT NULL DEFAULT 'image',
      "postId" integer,
      "metadata" jsonb NOT NULL DEFAULT '{}',
      "nsfwLevel" integer NOT NULL DEFAULT 0,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      "ingestion" "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "blockedFor" text,
      "updatedAt" timestamp NOT NULL DEFAULT '2020-01-01',
      "url" text NOT NULL DEFAULT 'key-7301',
      "needsReview" text,
      "userId" integer NOT NULL DEFAULT 1,
      "pHash" bigint,
      "modelRestricted" boolean NOT NULL DEFAULT false,
      "minor" boolean NOT NULL DEFAULT false,
      "poi" boolean NOT NULL DEFAULT false,
      "acceptableMinor" boolean NOT NULL DEFAULT false,
      "tosViolation" boolean NOT NULL DEFAULT false
    );
    ${CSAM_LINK_TABLES_SQL}
    ${WITHHELD_TABLES_SQL}
    ALTER TABLE "User" ADD COLUMN "deletedAt" timestamp, ADD COLUMN "profilePictureId" int;
    ALTER TABLE "Model" ADD COLUMN status text NOT NULL DEFAULT 'Published', ADD COLUMN "deletedAt" timestamp,
      ADD COLUMN "userId" int;
    ALTER TABLE "ModelVersion" ADD COLUMN status text NOT NULL DEFAULT 'Published';
    CREATE TABLE "KnightsQueueItem" (
      id int PRIMARY KEY, "imageId" int NOT NULL, status text NOT NULL, "minRank" text NOT NULL,
      "resolvedValue" text, reason text, "questionKey" text NOT NULL DEFAULT 'knights.image.nsfwLevel'
    );
    CREATE TABLE "KnightsVote" (
      "itemId" int NOT NULL, "playerId" int NOT NULL, stage text NOT NULL, answer text NOT NULL,
      weight double precision NOT NULL, "blockReason" text
    );
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY, "userId" int, activity text NOT NULL, "entityType" text, "entityId" int,
      "createdAt" timestamp NOT NULL DEFAULT now(), details jsonb
    );
    -- What the search-document requeue of a lifted image reads.
    CREATE TABLE "ModelVersionShowcaseItem" ("modelVersionId" int, "imageId" int, source text, removed boolean);
    CREATE TABLE "ComicProject" (id int PRIMARY KEY, "coverImageId" int);
    CREATE TABLE "Collection" (id int PRIMARY KEY, "imageId" int, "userId" int);
    CREATE INDEX "Collection_imageId_idx" ON "Collection" ("imageId");
    CREATE TABLE "CollectionItem" ("collectionId" int, "imageId" int, "postId" int, "modelId" int,
      "articleId" int, "model3dId" int);
    CREATE TABLE "Model3D" (id int PRIMARY KEY, "thumbnailImageId" int);
  `);
  await applyCsamReportListing((sql) => holder.pg.exec(sql));
});
afterAll(async () => {
  await holder.pg.close();
});

type Row = {
  nsfwLevel: number;
  nsfwLevelLocked: boolean;
  metadata: Record<string, unknown>;
  ingestion: string;
  blockedFor: string | null;
  needsReview: string | null;
  modelRestricted: boolean;
  minor: boolean;
  poi: boolean;
  acceptableMinor: boolean;
};

async function seed(o: Partial<Row> = {}) {
  const row: Row = {
    nsfwLevel: R,
    nsfwLevelLocked: false,
    metadata: {},
    ingestion: 'Scanned',
    blockedFor: null,
    needsReview: null,
    modelRestricted: false,
    minor: false,
    poi: false,
    acceptableMinor: false,
    ...o,
  };
  await holder.pg.exec(`
    DELETE FROM "Image"; DELETE FROM "Post"; DELETE FROM "ModActivity"; DELETE FROM "CsamReport";
    DELETE FROM "KnightsQueueItem"; DELETE FROM "KnightsVote";
    INSERT INTO "Post" (id, "publishedAt") VALUES (${POST}, '2026-01-01');
  `);
  await holder.pg.query(
    `INSERT INTO "Image" ("id","postId","metadata","nsfwLevel","nsfwLevelLocked","ingestion","blockedFor",
       "needsReview","modelRestricted","minor","poi","acceptableMinor")
     VALUES ($1, ${POST}, $2, $3, $4, $5::"ImageIngestionStatus", $6, $7, $8, $9, $10, $11)`,
    [
      IMAGE,
      JSON.stringify(row.metadata),
      row.nsfwLevel,
      row.nsfwLevelLocked,
      row.ingestion,
      row.blockedFor,
      row.needsReview,
      row.modelRestricted,
      row.minor,
      row.poi,
      row.acceptableMinor,
    ]
  );
}
const stored = async () =>
  (await holder.pg.query<Row>(`SELECT * FROM "Image" WHERE id=$1`, [IMAGE])).rows[0];
const activity = async () =>
  (
    await holder.pg.query<{ userId: number; activity: string; entityId: number; details: unknown }>(
      `SELECT "userId", activity, "entityId", details FROM "ModActivity" WHERE "entityType" = 'image'`
    )
  ).rows;

/** A consensus item for `imageId`, settled on `value`, with the answers counted at its stage. */
async function item({
  id = ITEM,
  imageId = IMAGE,
  status = 'Resolved',
  value = String(PG13),
  reason = null as string | null,
  questionKey = 'knights.image.nsfwLevel',
} = {}) {
  await holder.pg.query(
    `INSERT INTO "KnightsQueueItem" (id, "imageId", status, "minRank", "resolvedValue", reason, "questionKey")
     VALUES ($1, $2, $3, 'Templar', $4, $5, $6)`,
    [id, imageId, status, value, reason, questionKey]
  );
  await holder.pg.exec(`
    INSERT INTO "KnightsVote" ("itemId", "playerId", stage, answer, weight) VALUES
      (${id}, 1, 'Templar', '2', 1), (${id}, 2, 'Templar', '2', 2), (${id}, 3, 'Templar', '2', 1),
      (${id}, 4, 'Templar', '4', 1),
      -- Not counted: an uncounted answer, and one from the stage before.
      (${id}, 5, 'Templar', '4', 0), (${id}, 6, 'Knight', '4', 1);
  `);
}

const sourcesOn = () =>
  redisMock.sysRedis.get.mockResolvedValue(
    JSON.stringify({ enabled: true, sfwRate: 0, nsfwRate: 0 })
  );

beforeEach(() => {
  vi.clearAllMocks();
  clearKnightsSourcesConfigCache();
  sourcesOn();
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = Prisma.sql(strings, ...values);
    return holder.pg.query(query.text, query.values as unknown[]);
  };
  dbMock.dbWrite.$queryRaw.mockImplementation(
    (async (strings: TemplateStringsArray, ...values: unknown[]) =>
      (await run(strings, ...values)).rows) as never
  );
  dbMock.dbWrite.$executeRaw.mockImplementation(
    (async (strings: TemplateStringsArray, ...values: unknown[]) =>
      (await run(strings, ...values)).affectedRows ?? 0) as never
  );
  dbMock.dbWrite.image.findUnique.mockImplementation(
    (async () =>
      (await holder.pg.query(`SELECT * FROM "Image" WHERE id=$1`, [IMAGE])).rows[0] ??
      null) as never
  );
});

const write = (nsfwLevel = 8, itemId?: number) =>
  setImageNsfwLevelFromKnights({ id: IMAGE, nsfwLevel, userId: PLAYER, itemId });

describe('setImageNsfwLevelFromKnights', () => {
  it('rates and locks an unlocked image, and runs the side effects once', async () => {
    await seed();
    expect(await write(8)).toEqual({ applied: true });

    expect(await stored()).toMatchObject({
      nsfwLevel: 8,
      nsfwLevelLocked: true,
      metadata: { nsfwLevelReason: 'Knights Vote' },
    });
    expect(refreshThumbnailCache).toHaveBeenCalledTimes(1);
    // The version showcase filters by level, so the image's post caches are busted.
    expect(bustCachesForPosts).toHaveBeenCalledExactlyOnceWith(POST);
    expect(dbMock.dbWrite.imageRatingRequest.updateMany).toHaveBeenCalledWith({
      where: { imageId: IMAGE, status: 'Pending' },
      data: { status: 'Actioned' },
    });
  });

  it('keeps the rest of the image metadata', async () => {
    await seed({ metadata: { prompt: 'kept' } });
    await write();
    expect((await stored()).metadata).toEqual({ prompt: 'kept', nsfwLevelReason: 'Knights Vote' });
  });

  it('may re-rate an image an earlier Knights vote locked', async () => {
    await seed({
      nsfwLevelLocked: true,
      nsfwLevel: 2,
      metadata: { nsfwLevelReason: 'Knights Vote' },
    });
    expect(await write(8)).toEqual({ applied: true });
    expect((await stored()).nsfwLevel).toBe(8);
  });

  it('leaves an image a moderator locked alone and reports the moderator level', async () => {
    await seed({
      nsfwLevelLocked: true,
      nsfwLevel: 2,
      metadata: { nsfwLevelReason: 'Moderator review' },
    });
    expect(await write(8)).toEqual({ applied: false, reason: 'locked', currentLevel: 2 });
    expect(await stored()).toMatchObject({ nsfwLevel: 2, nsfwLevelLocked: true });
    expect(refreshThumbnailCache).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.imageRatingRequest.updateMany).not.toHaveBeenCalled();
    expect(await activity()).toEqual([]);
  });

  // A vote holds no grant: it does not lower what is withheld from a moderator without one. The
  // Knights app reads `locked` as final and hands the image to a moderator at its current level.
  it('does not lower a withheld image, and answers locked at its current level', async () => {
    await seed({ needsReview: 'csam' });
    expect(await write(2)).toEqual({ applied: false, reason: 'locked', currentLevel: 4 });
    expect((await stored()).nsfwLevel).toBe(4);
    expect(refreshThumbnailCache).not.toHaveBeenCalled();
  });

  it('does not give an unrated withheld image its first rating', async () => {
    await seed({ needsReview: 'csam', nsfwLevel: 0 });
    expect(await write(4)).toEqual({ applied: false, reason: 'locked', currentLevel: 0 });
    expect((await stored()).nsfwLevel).toBe(0);
  });

  it('control: raises a withheld image, and lowers a clean one', async () => {
    await seed({ needsReview: 'csam' });
    expect(await write(8)).toEqual({ applied: true });
    await seed();
    expect(await write(2)).toEqual({ applied: true });
    expect((await stored()).nsfwLevel).toBe(2);
  });

  it('leaves a moderator-locked image with no recorded reason alone', async () => {
    await seed({ nsfwLevelLocked: true, nsfwLevel: 2 });
    expect(await write(8)).toMatchObject({ applied: false, reason: 'locked' });
    expect((await stored()).nsfwLevel).toBe(2);
  });

  it.each([
    ['a Blocked level', { nsfwLevel: 32 }],
    ['a block reason', { blockedFor: 'tos' }],
    ['Blocked ingestion', { ingestion: 'Blocked' }],
  ])('refuses an image with %s, even when unlocked', async (_label, marker) => {
    await seed(marker);
    expect(await write(8)).toMatchObject({ applied: false, reason: 'blocked' });
    expect(await stored()).toMatchObject({ nsfwLevelLocked: false });
    expect((await stored()).nsfwLevel).toBe('nsfwLevel' in marker ? marker.nsfwLevel : 4);
    expect(refreshThumbnailCache).not.toHaveBeenCalled();
  });

  // A song is published only by its own scan; a lock would stand in for that scan.
  it('refuses a song as locked and writes nothing', async () => {
    await seed();
    await holder.pg.query(`UPDATE "Image" SET type = 'audio' WHERE id = $1`, [IMAGE]);

    expect(await write(8)).toEqual({ applied: false, reason: 'locked', currentLevel: 4 });

    expect(await stored()).toMatchObject({ nsfwLevel: 4, nsfwLevelLocked: false, metadata: {} });
    expect(refreshThumbnailCache).not.toHaveBeenCalled();
  });

  it('refuses an image that is not there', async () => {
    await seed();
    await holder.pg.query(`DELETE FROM "Image"`);
    expect(await write()).toEqual({ applied: false, reason: 'missing', currentLevel: null });
    expect(refreshThumbnailCache).not.toHaveBeenCalled();
  });

  // Only the legacy game's write records its level as the grace rating; this path never did.
  it('leaves the grace rating of a grace-marked row alone', async () => {
    await seed({ metadata: { accountDeletionPriorIngestion: 'Scanned' } });
    expect(await write(8)).toEqual({ applied: true });
    expect((await stored()).metadata).toEqual({
      accountDeletionPriorIngestion: 'Scanned',
      nsfwLevelReason: 'Knights Vote',
    });
  });

  it('logs one activity row per write, with what it changed', async () => {
    await seed();
    await write(8);
    expect(await activity()).toEqual([
      {
        userId: PLAYER,
        activity: 'setNsfwLevelKono',
        entityId: IMAGE,
        details: { from: 4, to: 8, itemId: null, stage: null, tally: {}, lifted: false },
      },
    ]);
  });
});

// A consensus below R unhides an image its base model's mature restriction hid, but only when
// nothing else hides it (docs/features/knights-sources.md, restricted-review).
describe('a lift of a restricted image below R', () => {
  const restricted = (o: Partial<Row> = {}) => seed({ modelRestricted: true, ...o });

  it('writes the level and logs it as a lift, with the consensus that made it', async () => {
    await restricted();
    await item();

    expect(await write(PG13, ITEM)).toEqual({ applied: true });

    expect(await stored()).toMatchObject({ nsfwLevel: PG13, nsfwLevelLocked: true });
    // The flag stays: a later R+ consensus hides the image again.
    expect((await stored()).modelRestricted).toBe(true);
    expect(await activity()).toEqual([
      {
        userId: PLAYER,
        activity: 'setNsfwLevelKono',
        entityId: IMAGE,
        details: {
          from: R,
          to: PG13,
          itemId: ITEM,
          stage: 'Templar',
          tally: { '2': 3, '4': 1 },
          lifted: true,
        },
      },
    ]);
  });

  it('queues the model, collection and bounty documents that show it', async () => {
    await restricted();
    await item();
    await holder.pg.exec(`
      UPDATE "Post" SET "modelVersionId" = 70 WHERE id = ${POST};
      INSERT INTO "ModelVersion" (id, "modelId") VALUES (70, 80);
      INSERT INTO "Model" (id) VALUES (80);
      INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES (90, ${IMAGE});
      INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES (${IMAGE}, 100, 'Bounty');
    `);
    const models = vi.spyOn(modelsSearchIndex, 'queueUpdate').mockResolvedValue(undefined as never);
    const collections = vi
      .spyOn(collectionsSearchIndex, 'queueUpdate')
      .mockResolvedValue(undefined as never);
    const bounties = vi
      .spyOn(bountiesSearchIndex, 'queueUpdate')
      .mockResolvedValue(undefined as never);
    try {
      expect(await write(PG13, ITEM)).toEqual({ applied: true });

      const ids = (spy: { mock: { calls: unknown[][] } }) =>
        spy.mock.calls.flatMap(([items]) => (items as { id: number }[]).map((x) => x.id));
      expect([ids(models), ids(collections), ids(bounties)]).toEqual([[80], [90], [100]]);
    } finally {
      models.mockRestore();
      collections.mockRestore();
      bounties.mockRestore();
      await holder.pg.exec(
        `DELETE FROM "ModelVersion"; DELETE FROM "Model"; DELETE FROM "CollectionItem"; DELETE FROM "ImageConnection";`
      );
    }
  });

  // The inverse of a lift: a restricted image going back to R or above hides again, so the documents the lift
  // rebuilt must drop it too.
  describe('hiding a restricted image again', () => {
    const queuedDocuments = async (rerate: () => Promise<unknown>) => {
      await holder.pg.exec(`
        UPDATE "Post" SET "modelVersionId" = 70 WHERE id = ${POST};
        INSERT INTO "ModelVersion" (id, "modelId") VALUES (70, 80);
        INSERT INTO "Model" (id) VALUES (80);
        INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES (90, ${IMAGE});
        INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES (${IMAGE}, 100, 'Bounty');
      `);
      const spies = [modelsSearchIndex, collectionsSearchIndex, bountiesSearchIndex].map((index) =>
        vi.spyOn(index, 'queueUpdate').mockResolvedValue(undefined as never)
      );
      try {
        await rerate();
        return spies.map((spy) =>
          spy.mock.calls.flatMap(([items]) => (items as { id: number }[]).map((x) => x.id))
        );
      } finally {
        spies.forEach((spy) => spy.mockRestore());
        await holder.pg.exec(
          `DELETE FROM "ModelVersion"; DELETE FROM "Model"; DELETE FROM "CollectionItem"; DELETE FROM "ImageConnection";`
        );
      }
    };
    const lifted = { modelRestricted: true, nsfwLevel: PG13, nsfwLevelLocked: true };
    const moderatorRerate = (nsfwLevel: number) =>
      updateImageNsfwLevel({ id: IMAGE, nsfwLevel, userId: 77, isModerator: true });

    it('queues the documents when a Knights consensus puts a lifted image back to R', async () => {
      await seed({ ...lifted, metadata: { nsfwLevelReason: 'Knights Vote' } });
      expect(await queuedDocuments(() => write(R))).toEqual([[80], [90], [100]]);
    });

    it('queues the documents when a moderator puts a lifted image back to R, as the revert does', async () => {
      await seed(lifted);
      expect(await queuedDocuments(() => moderatorRerate(R))).toEqual([[80], [90], [100]]);
    });

    it('a live revert puts a logged lift back to R as a moderator rating and queues its documents', async () => {
      await seed({ ...lifted, metadata: { nsfwLevelReason: 'Knights Vote' } });
      await holder.pg.exec(`
        INSERT INTO "ModActivity" (activity, "entityType", "entityId", "createdAt", details)
          VALUES ('setNsfwLevelKono', 'image', ${IMAGE}, '2026-11-30 12:00:00',
            '{"from": ${R}, "to": ${PG13}, "itemId": ${ITEM}, "lifted": true}');
      `);
      // The moderator rating is a Prisma update; this image carries no block marker, so its guard is not in play.
      dbMock.dbWrite.image.update.mockImplementation((async ({ where, data }: never) => {
        const { id } = where as { id: number };
        const { nsfwLevel, nsfwLevelLocked, metadata } = data as Record<string, unknown>;
        await holder.pg.query(
          `UPDATE "Image" SET "nsfwLevel" = $2, "nsfwLevelLocked" = $3, metadata = $4 WHERE id = $1`,
          [id, nsfwLevel, nsfwLevelLocked, JSON.stringify(metadata)]
        );
        return {};
      }) as never);
      let result: unknown;
      const queued = await queuedDocuments(async () => {
        result = await revertRestrictedReviewUnhides(
          { since: new Date('2026-11-30T00:00:00Z'), dryRun: false },
          { actorId: 77, csamReview: false }
        );
      });

      expect(result).toEqual({
        reverted: [{ imageId: IMAGE, from: R, to: PG13 }],
        wouldRevert: [],
        skipped: [],
      });
      expect(await stored()).toMatchObject({ nsfwLevel: R, nsfwLevelLocked: true });
      expect((await stored()).metadata).not.toMatchObject({ nsfwLevelReason: 'Knights Vote' });
      expect(queued).toEqual([[80], [90], [100]]);
    });

    it('queues the documents when a moderator unhides a restricted image below R', async () => {
      await seed({ modelRestricted: true, nsfwLevel: R });
      expect(await queuedDocuments(() => moderatorRerate(PG13))).toEqual([[80], [90], [100]]);
    });

    it.each([
      ['an unrestricted image goes to R', { nsfwLevel: PG13 }, R],
      ['a restricted image stays hidden from R to X', { modelRestricted: true, nsfwLevel: R }, 8],
    ])('queues nothing when %s', async (_label, row, to) => {
      await seed(row);
      expect(await queuedDocuments(() => moderatorRerate(to))).toEqual([[], [], []]);
    });
  });

  const refusedAsHeld = async (expected: { reason: string } = { reason: 'held' }) => {
    expect(await write(PG13, ITEM)).toEqual({ applied: false, currentLevel: R, ...expected });
    expect(await stored()).toMatchObject({ nsfwLevel: R, nsfwLevelLocked: false });
    expect(await activity()).toEqual([]);
    expect(refreshThumbnailCache).not.toHaveBeenCalled();
  };

  // Anything else that hides the image keeps it hidden. Held and withheld
  // images were already refused before this guard (`locked`), and so were blocked ones.
  it.each([
    ['held for CSAM review', { needsReview: 'csam' }, 'locked'],
    ['held for minor review', { needsReview: 'minor' }, 'held'],
    ['held for real-person review', { needsReview: 'poi' }, 'held'],
    ['flagged minor', { minor: true }, 'held'],
    ['flagged as a real person', { poi: true }, 'held'],
    ['an acceptable minor', { acceptableMinor: true }, 'held'],
    ['blocked', { blockedFor: 'tos' }, 'blocked'],
    ['not scanned yet', { ingestion: 'Pending' }, 'held'],
  ] as const)('refuses a lift of an image %s', async (_label, hold, reason) => {
    await restricted(hold);
    await item();
    await refusedAsHeld({ reason });
  });

  it('refuses a lift of an image listed on a CSAM report', async () => {
    await restricted();
    await item();
    await holder.pg.query(`INSERT INTO "CsamReport" ("userId", images) VALUES (1, $1)`, [
      JSON.stringify([{ id: IMAGE }]),
    ]);
    await refusedAsHeld({ reason: 'locked' });
  });

  it('refuses a lift on a post that is not published', async () => {
    await restricted();
    await item();
    await holder.pg.exec(`UPDATE "Image" SET "postId" = NULL`);
    await refusedAsHeld();
  });

  // A player's minors block holds the lift whatever the consensus.
  it.each(['InappropriateMinors', 'RealisticMinors'])(
    'refuses a lift when a player blocked it for %s, at any stage and weight',
    async (blockReason) => {
      await restricted();
      await item();
      await holder.pg.query(
        `INSERT INTO "KnightsVote" ("itemId", "playerId", stage, answer, weight, "blockReason")
         VALUES ($1, 9, 'Knight', '32', 0, $2)`,
        [ITEM, blockReason]
      );
      await refusedAsHeld();
    }
  );

  it('control: a Blocked vote for another reason does not hold the lift', async () => {
    await restricted();
    await item();
    await holder.pg.query(
      `INSERT INTO "KnightsVote" ("itemId", "playerId", stage, answer, weight, "blockReason")
       VALUES ($1, 9, 'Templar', '32', 1, 'Bestiality')`,
      [ITEM]
    );
    expect(await write(PG13, ITEM)).toEqual({ applied: true });
  });

  it('refuses a lift without a consensus item', async () => {
    await restricted();
    await refusedAsHeld();
  });

  it('refuses a lift sent without an itemId as held, not paused, while the sources are off', async () => {
    await restricted();
    redisMock.sysRedis.get.mockResolvedValue(JSON.stringify({ enabled: false }));
    expect(await write(PG13)).toEqual({ applied: false, currentLevel: R, reason: 'held' });
    expect(await stored()).toMatchObject({ nsfwLevel: R, nsfwLevelLocked: false });
    expect(await activity()).toEqual([]);
  });

  it.each([
    ['another image', { imageId: OTHER_IMAGE }],
    ['a different level', { value: '1' }],
    ['no consensus, re-rated to its most-voted level', { reason: NO_CONSENSUS_RERATE_REASON }],
    ['not resolved', { status: 'Open' }],
    ['another question', { questionKey: 'knights.yesno.other' }],
  ])('refuses a lift whose item settled %s', async (_label, o) => {
    await restricted();
    await item(o);
    await refusedAsHeld();
  });

  it('throws, writing nothing, while the Knights sources are switched off or unreadable', async () => {
    await restricted();
    await item();
    redisMock.sysRedis.get.mockResolvedValue(JSON.stringify({ enabled: false }));
    await expect(write(PG13, ITEM)).rejects.toThrow();
    clearKnightsSourcesConfigCache();
    redisMock.sysRedis.get.mockRejectedValue(new Error('redis down'));
    await expect(write(PG13, ITEM)).rejects.toThrow();

    expect(await stored()).toMatchObject({ nsfwLevel: R, nsfwLevelLocked: false });
    expect(await activity()).toEqual([]);
  });

  it('applies a write that is not a lift without reading the switch, and logs it unlifted', async () => {
    await restricted();
    redisMock.sysRedis.get.mockRejectedValue(new Error('redis down'));

    expect(await write(8)).toEqual({ applied: true });

    expect((await stored()).nsfwLevel).toBe(8);
    expect(await activity()).toEqual([
      expect.objectContaining({
        details: { from: R, to: 8, itemId: null, stage: null, tally: {}, lifted: false },
      }),
    ]);
  });

  it('control: lowers an unrestricted R image without an item', async () => {
    await seed();
    expect(await write(PG13)).toEqual({ applied: true });
    expect((await stored()).nsfwLevel).toBe(PG13);
  });
});

// The in-site game writes through `updateImageNsfwLevel` and has no item: its lifts always fail closed.
describe('the legacy consensus write', () => {
  const consensus = (nsfwLevel: number) =>
    updateImageNsfwLevel({
      id: IMAGE,
      nsfwLevel,
      userId: PLAYER,
      isModerator: true,
      activity: 'setNsfwLevelKono',
    });

  it('refuses a lift of a restricted image', async () => {
    await seed({ modelRestricted: true });
    expect(await consensus(PG13)).toBeUndefined();
    expect(await stored()).toMatchObject({ nsfwLevel: R, nsfwLevelLocked: false });
    expect(await activity()).toEqual([]);
  });

  // The game escalates an undefined answer to the Inquisitors; a throw would fail the deciding vote and void the round.
  it.each([
    ['off', () => redisMock.sysRedis.get.mockResolvedValue(JSON.stringify({ enabled: false }))],
    ['unreadable', () => redisMock.sysRedis.get.mockRejectedValue(new Error('redis down'))],
  ])(
    'refuses a lift of a restricted image without throwing while the sources are %s',
    async (_label, set) => {
      await seed({ modelRestricted: true });
      set();
      expect(await consensus(PG13)).toBeUndefined();
      expect(await stored()).toMatchObject({ nsfwLevel: R, nsfwLevelLocked: false });
      expect(await activity()).toEqual([]);
    }
  );

  it('records its level as the grace rating of a grace-marked row', async () => {
    await seed({ metadata: { accountDeletionPriorIngestion: 'Scanned' } });
    expect(await consensus(8)).toBe(8);
    expect((await stored()).metadata).toMatchObject({
      accountDeletionPriorNsfwLevel: 8,
      accountDeletionPriorNsfwLevelLocked: true,
    });
  });

  it('writes any other level and logs it once', async () => {
    await seed({ modelRestricted: true });
    expect(await consensus(8)).toBe(8);
    expect((await stored()).nsfwLevel).toBe(8);
    expect(await activity()).toEqual([
      expect.objectContaining({
        activity: 'setNsfwLevelKono',
        details: { from: R, to: 8, itemId: null, stage: null, tally: {}, lifted: false },
      }),
    ]);
  });
});
