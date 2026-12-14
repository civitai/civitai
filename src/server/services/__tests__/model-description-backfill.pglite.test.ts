import { imageUseTablesSql } from '@civitai/db-queries/test/image-uses';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { Prisma } from '@prisma/client';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * The model description backfill against real rows: which uuids get rows (issued to the owner, or
 * the snapshot map's for the owner), that a re-run adds nothing, that it never ingests directly, and
 * that rollback restores the level it raised. Ids and uuids are invented.
 */

const issued = vi.hoisted(() => new Map<string, number>());
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: { $query: async () => [] } }));
const pgRead = vi.hoisted(() => ({ query: undefined as unknown as (sql: Prisma.Sql) => unknown }));
vi.mock('~/server/db/pgDb', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pgDbRead: {
    cancellableQuery: async (sql: Prisma.Sql) => ({
      cancel: async () => undefined,
      result: () => pgRead.query(sql),
    }),
  },
}));
// Every ingestion request is logged as `<name>:enqueue` before it is sent (enqueueImageIngestion).
const enqueued = () =>
  (loggingMock.logToAxiom.mock.calls as [{ name?: string }][]).filter(([entry]) =>
    String(entry?.name ?? '').endsWith(':enqueue')
  );

const { backfillModels, rollbackModels, runBackfill } = await import(
  '~/server/api-routes/admin/temp/migrate-model-description-images'
);

const OWNER = 7;
const OTHER = 8;
const ISSUED = '11111111-1111-4111-8111-111111111111';
const MAPPED = '22222222-2222-4222-8222-222222222222';
const SHARED = '33333333-3333-4333-8333-333333333333';
const UNMAPPED = '44444444-4444-4444-8444-444444444444';
const OTHERS_KEY = '55555555-5555-4555-8555-555555555555';
const img = (uuid: string) =>
  `<p><img src="https://image.civitai.com/x/${uuid}/original=true" /></p>`;
const DESCRIPTION = [ISSUED, MAPPED, SHARED, UNMAPPED, OTHERS_KEY].map(img).join('');
const map = () =>
  new Map([
    [MAPPED, { ownerId: OWNER, multiOwner: false }],
    [SHARED, { ownerId: OWNER, multiOwner: true }],
  ]);

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
    CREATE TYPE "NsfwLevel" AS ENUM ('None', 'Soft', 'Mature', 'X', 'Blocked');
    CREATE TABLE "Image" (
      id serial PRIMARY KEY, url text NOT NULL, "userId" int NOT NULL, type "MediaType" NOT NULL DEFAULT 'image',
      name text, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Pending', "scanRequestedAt" timestamp(3),
      "nsfwLevel" int NOT NULL DEFAULT 0, "needsReview" text, "postId" int,
      "acceptableMinor" boolean NOT NULL DEFAULT false, "tosViolation" boolean NOT NULL DEFAULT false,
      "blockedFor" text, "createdAt" timestamp(3) NOT NULL DEFAULT now(), "updatedAt" timestamp(3),
      metadata jsonb, nsfw "NsfwLevel", "nsfwLevelLocked" boolean, "hideMeta" boolean, minor boolean,
      poi boolean, "modelRestricted" boolean
    );
    CREATE TABLE "ImageConnection" ("imageId" int NOT NULL, "entityId" int NOT NULL, "entityType" text NOT NULL,
      PRIMARY KEY ("imageId", "entityType", "entityId"));
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "userId" int NOT NULL, nsfw boolean NOT NULL DEFAULT false, "nsfwLevel" int NOT NULL,
      "sfwName" text, "sfwCoverImageId" int, meta jsonb, status text NOT NULL DEFAULT 'Published',
      description text, "sfwDescription" text
    );
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int, "nsfwLevel" int, status text);
    CREATE TABLE "Post" (id int PRIMARY KEY, "modelVersionId" int, "userId" int, "publishedAt" timestamp);
    CREATE TYPE "JobQueueType" AS ENUM ('ImageScan');
    CREATE TYPE "EntityType" AS ENUM ('Image');
    CREATE TABLE "JobQueue" (type "JobQueueType" NOT NULL, "entityType" "EntityType" NOT NULL,
      "entityId" int NOT NULL, "createdAt" timestamp NOT NULL DEFAULT now(), data jsonb,
      PRIMARY KEY ("entityType", "entityId", type));
  `);
  await h.pg.exec(imageUseTablesSql);
  await applyCsamReportListing((sql) => h.pg.exec(sql));
  await h.pg.exec(
    readFileSync(
      path.resolve(
        __dirname,
        '../../../../packages/civitai-db-schema/prisma/migrations/20261209120000_model_ownership/migration.sql'
      ),
      'utf8'
    )
  );
  // The reader filter's columns, for the served checks.
  await h.pg.exec(`ALTER TABLE "Model" ADD COLUMN minor boolean NOT NULL DEFAULT false`);
  pgRead.query = async (sql) => {
    // pgDb's ModelStatus cast has no type here: the column is text.
    const text = sql.text.replace(/::"ModelStatus"/g, '');
    return h.prisma.$queryRawUnsafe(text, ...sql.values);
  };
}, 60_000);
afterAll(() => h.stop());

beforeEach(async () => {
  const w = dbMock.dbWrite as unknown as Record<string, any>;
  w.$transaction.mockImplementation(((fn: never, opts: never) =>
    h.prisma.$transaction(fn, opts)) as never);
  // Straight to PGlite, as updateModelNsfwLevels' other tests run it: its UPDATE … RETURNING
  // through the socket left Prisma's next query with a closed connection.
  const raw = async (strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
    const q = 'strings' in strings ? strings : Prisma.sql(strings, ...values);
    return h.pg.query(q.text, q.values as unknown[]);
  };
  w.$queryRaw.mockImplementation(
    (async (...args: Parameters<typeof raw>) => (await raw(...args)).rows) as never
  );
  w.$executeRaw.mockImplementation(
    (async (...args: Parameters<typeof raw>) => (await raw(...args)).affectedRows ?? 0) as never
  );
  w.image.findMany.mockImplementation(((args: never) => h.prisma.image.findMany(args)) as never);
  w.imageConnection.deleteMany.mockImplementation(((args: never) =>
    h.prisma.imageConnection.deleteMany(args)) as never);
  issued.clear();
  issued.set(ISSUED, OWNER);
  issued.set(OTHERS_KEY, OTHER);
  redisMock.redis.mGet.mockImplementation((async (keys: string[]) =>
    keys.map((k) => {
      const owner = issued.get(k.slice(k.lastIndexOf(':') + 1));
      return owner ? String(owner) : null;
    })) as never);
  loggingMock.logToAxiom.mockClear();
  await h.pg.exec(`
    TRUNCATE "Image", "ImageConnection", "Model", "ModelVersion", "JobQueue";
    INSERT INTO "Model" (id, "userId", "nsfwLevel", description) VALUES
      (1, ${OWNER}, 1, '${DESCRIPTION}'), (2, ${OWNER}, 1, '<p>no media</p>');
  `);
});

const stats = () => ({
  models: 0,
  uuids: 0,
  rowsCreated: 0,
  connectionsCreated: 0,
  issuerRows: 0,
  mapRows: 0,
  refusedIssuedToOthers: 0,
  refusedOtherOwner: 0,
  sharedMapEntries: 0,
  mapOtherOwner: 0,
  unmapped: 0,
  reownedRows: 0,
  reownedIssued: 0,
  refusedOnPreHistoryModels: 0,
  offSiteImages: 0,
  pendingQueued: 0,
  failedRanges: [] as string[],
  errors: 0,
});
const model1 = { id: 1, userId: OWNER, description: DESCRIPTION, sfwDescription: null };
// Through Prisma's connection: a direct PGlite read after a Prisma write can drop the socket's
// connection (pglite-prisma.ts).
const sql = <T>(text: string) => h.prisma.$queryRawUnsafe<T[]>(text);
const rows = () =>
  sql<{ url: string; userId: number; ingestion: string }>(
    `SELECT url, "userId", ingestion::text FROM "Image" ORDER BY url`
  );
const connections = async () =>
  (
    await sql<{ url: string }>(
      `SELECT i.url FROM "ImageConnection" ic JOIN "Image" i ON i.id = ic."imageId"
       WHERE ic."entityType" = 'Model' AND ic."entityId" = 1 ORDER BY 1`
    )
  ).map((r) => r.url);
const run = (dryRun: boolean, reown = false) =>
  runBackfill(
    { dryRun, rollback: false, batchSize: 250, concurrency: 1, start: 0, end: undefined, reown },
    map(),
    { on: () => undefined }
  );

describe('model description backfill', () => {
  it('dry run counts and writes nothing', async () => {
    const result = await run(true);
    expect(result).toMatchObject({
      models: 1,
      uuids: 5,
      rowsCreated: 2,
      issuerRows: 1,
      mapRows: 1,
      refusedIssuedToOthers: 1,
      sharedMapEntries: 1,
      unmapped: 1,
    });
    expect(await rows()).toEqual([]);
    expect(await sql(`SELECT meta FROM "Model" WHERE id = 1`)).toEqual([{ meta: null }]);
  });

  it('creates Pending rows for the issuer and map uuids only, never ingests, and a re-run adds none', async () => {
    const first = await run(false);
    expect(first).toMatchObject({ rowsCreated: 2, connectionsCreated: 2 });
    expect(await rows()).toEqual([
      { url: ISSUED, userId: OWNER, ingestion: 'Pending' },
      { url: MAPPED, userId: OWNER, ingestion: 'Pending' },
    ]);
    expect(await connections()).toEqual([ISSUED, MAPPED]);
    expect(enqueued()).toEqual([]);

    const second = await run(false);
    expect(second).toMatchObject({ rowsCreated: 0, connectionsCreated: 0 });
    expect(await rows()).toHaveLength(2);
  });

  it('resumes from start: models below it are not touched', async () => {
    await runBackfill(
      {
        dryRun: false,
        rollback: false,
        batchSize: 250,
        concurrency: 1,
        start: 2,
        end: undefined,
        reown: false,
      },
      map(),
      { on: () => undefined }
    );
    expect(await rows()).toEqual([]);
  });

  // Decided in the 2026-12-10 review: the backfill queues these itself rather than leave a one-off
  // enqueue to be remembered, since the ingest cron reads only the JobQueue.
  it('queues a linked row already Pending and in no queue, once; a dry run only counts it', async () => {
    await h.pg.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "createdAt") VALUES
        (101, '${ISSUED}', ${OWNER}, 'Pending', now() - interval '30 days'),
        (102, '${MAPPED}', ${OWNER}, 'Scanned', now() - interval '30 days'),
        (103, '${SHARED}', ${OWNER}, 'Pending', now() - interval '30 days');
      INSERT INTO "JobQueue" (type, "entityType", "entityId") VALUES ('ImageScan', 'Image', 103);
    `);
    const queued = async () =>
      (await sql<{ id: number }>(`SELECT "entityId" AS id FROM "JobQueue" ORDER BY 1`)).map(
        (r) => r.id
      );

    expect(await run(true)).toMatchObject({ pendingQueued: 1 });
    expect(await queued()).toEqual([103]);

    expect(await run(false)).toMatchObject({ pendingQueued: 1, connectionsCreated: 3 });
    // Control: the Scanned row is linked but not queued; the queued one is not queued twice.
    expect(await queued()).toEqual([101, 103]);

    expect(await run(false)).toMatchObject({ pendingQueued: 0 });
    expect(await queued()).toEqual([101, 103]);
  });

  it('does not link a mapped uuid to another owner', async () => {
    const s = stats();
    await backfillModels([{ ...model1, userId: OTHER }], { dryRun: false, map: map(), stats: s });
    expect(s).toMatchObject({ mapOtherOwner: 1, rowsCreated: 1, issuerRows: 1 });
    expect((await rows()).map((r) => r.url)).toEqual([OTHERS_KEY]);
  });
});

describe('model description backfill rollback', () => {
  async function backfillAndScan(level: number) {
    await run(false);
    await h.prisma.$executeRawUnsafe(
      `UPDATE "Image" SET ingestion = 'Scanned', "nsfwLevel" = ${level}`
    );
    const { updateModelNsfwLevels } = await import('~/server/services/nsfwLevels.service');
    await updateModelNsfwLevels([1]);
  }
  const level = async () =>
    (await sql<{ nsfwLevel: number }>(`SELECT "nsfwLevel" FROM "Model" WHERE id = 1`))[0].nsfwLevel;

  it('restores the prior level of a model with no Published version, also after a re-run', async () => {
    await backfillAndScan(4);
    expect(await level()).toBe(1 | 4);
    await run(false);
    const result = await rollbackModels({ start: 0, end: 10, dryRun: false });
    expect(result).toMatchObject({ models: 1, levelsRestored: 1, connectionsDeleted: 2 });
    expect(await level()).toBe(1);
    expect(await connections()).toEqual([]);
  });

  it('restores it when a description image is rated safe as well', async () => {
    await backfillAndScan(4);
    await h.prisma.$executeRawUnsafe(
      `UPDATE "Image" SET "nsfwLevel" = 2 WHERE id = (SELECT min(id) FROM "Image")`
    );
    const { updateModelNsfwLevels } = await import('~/server/services/nsfwLevels.service');
    await updateModelNsfwLevels([1]);
    expect(await level()).toBe(1 | 4);
    await rollbackModels({ start: 0, end: 10, dryRun: false });
    expect(await level()).toBe(1);
  });

  it('keeps a later rise', async () => {
    await backfillAndScan(4);
    await h.prisma.$executeRawUnsafe(`UPDATE "Model" SET "nsfwLevel" = 1 | 4 | 8 WHERE id = 1`);
    await rollbackModels({ start: 0, end: 10, dryRun: false });
    expect(await level()).toBe(1 | 4 | 8);
  });

  it("removes only the connections it made, keeps a save's, and clears its meta", async () => {
    await backfillAndScan(4);
    // A save links one more image to the model after the backfill.
    await h.prisma.$executeRawUnsafe(
      `INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES (900, '${OTHERS_KEY}', ${OWNER}, 'Scanned', 1)`
    );
    await h.prisma.$executeRawUnsafe(
      `INSERT INTO "ImageConnection" ("imageId", "entityType", "entityId") VALUES (900, 'Model', 1)`
    );

    const result = await rollbackModels({ start: 0, end: 10, dryRun: false });

    expect(result).toMatchObject({ connections: 2, connectionsDeleted: 2 });
    expect(await connections()).toEqual([OTHERS_KEY]);
    const [{ meta }] = await sql<{ meta: Record<string, unknown> | null }>(
      `SELECT meta FROM "Model" WHERE id = 1`
    );
    expect(meta ?? {}).not.toHaveProperty('descriptionImagesBackfill');
  });

  it('works through the range in batches', async () => {
    await h.prisma.$executeRawUnsafe(
      `INSERT INTO "Model" (id, "userId", "nsfwLevel", description) VALUES (3, ${OWNER}, 1, '${img(
        MAPPED
      )}')`
    );
    await backfillAndScan(4);
    const marked = async () =>
      (
        await sql<{ id: number }>(
          `SELECT id FROM "Model" WHERE meta ? 'descriptionImagesBackfill' ORDER BY id`
        )
      ).map((r) => r.id);
    expect((await marked()).length).toBeGreaterThan(1);
    const backfilled = (await marked()).length;

    const result = await rollbackModels({ start: 0, end: 10, dryRun: false, batchSize: 1 });

    expect(result).toMatchObject({ models: backfilled, connections: 3, connectionsDeleted: 3 });
    expect(await marked()).toEqual([]);
    expect(await level()).toBe(1);
  });

  it('recomputes a model with a Published version', async () => {
    await h.prisma.$executeRawUnsafe(`INSERT INTO "ModelVersion" VALUES (1, 1, 1, 'Published')`);
    await backfillAndScan(4);
    expect(await level()).toBe(1 | 4);
    await rollbackModels({ start: 0, end: 10, dryRun: false });
    expect(await level()).toBe(1);
  });

  it('a re-run restores the level when the recompute failed', async () => {
    await h.prisma.$executeRawUnsafe(`INSERT INTO "ModelVersion" VALUES (1, 1, 1, 'Published')`);
    await backfillAndScan(4);
    await h.prisma.$executeRawUnsafe(
      `CREATE FUNCTION fail_level() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'recompute failed'; END $$`
    );
    await h.prisma.$executeRawUnsafe(
      `CREATE TRIGGER fail_level BEFORE UPDATE OF "nsfwLevel" ON "Model" FOR EACH ROW EXECUTE FUNCTION fail_level()`
    );
    try {
      await expect(rollbackModels({ start: 0, end: 10, dryRun: false })).rejects.toThrow();
    } finally {
      await h.prisma.$executeRawUnsafe(`DROP TRIGGER fail_level ON "Model"`);
      await h.prisma.$executeRawUnsafe(`DROP FUNCTION fail_level()`);
    }
    expect(await level()).toBe(1 | 4);

    await rollbackModels({ start: 0, end: 10, dryRun: false });

    expect(await level()).toBe(1);
  });
});

/**
 * A transferred model's description rows: the previous owner's rows are withheld from readers
 * (`servedBody` serves only the owner's), so a transfer moves them, and `reown` moves those of a
 * transfer made before that. A row used anywhere else stays its owner's.
 */
describe("a transferred model's description images", () => {
  const NEW_OWNER = 9;
  const MODEL = 3;
  const OWN_ROW = '66666666-6666-4666-8666-666666666666'; // the previous owner's row, only here
  const SHARED_ROW = '77777777-7777-4777-8777-777777777777'; // the previous owner's, also in an article
  const PREV_ISSUED = '88888888-8888-4888-8888-888888888888'; // no row, issued to the previous owner
  const TEXT = [OWN_ROW, SHARED_ROW, PREV_ISSUED].map(img).join('');
  const model3 = (userId: number) => ({
    id: MODEL,
    userId,
    description: TEXT,
    sfwDescription: null,
  });

  beforeEach(async () => {
    const r = dbMock.dbRead as unknown as Record<string, any>;
    r.$queryRaw.mockImplementation((async (strings: never, ...values: unknown[]) => {
      const q = 'strings' in (strings as object) ? strings : Prisma.sql(strings, ...values);
      return (await h.pg.query((q as Prisma.Sql).text, (q as Prisma.Sql).values as unknown[])).rows;
    }) as never);
    issued.set(PREV_ISSUED, OWNER);
    // ModelOwnership is append-only by trigger, so each test starts from a fresh copy of its rows.
    await h.pg.exec(`
      ALTER TABLE "ModelOwnership" DISABLE TRIGGER USER;
      DELETE FROM "ModelOwnership";
      ALTER TABLE "ModelOwnership" ENABLE TRIGGER USER;
      INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel") VALUES
        (31, '${OWN_ROW}', ${OWNER}, 'Scanned', 1),
        (32, '${SHARED_ROW}', ${OWNER}, 'Scanned', 1);
      INSERT INTO "ImageConnection" VALUES (32, 50, 'Article');
    `);
  });

  const servedTo = async (ownerId: number) => {
    const { servedModelDescriptions } = await import(
      '~/server/services/model-description-images.service'
    );
    const [served] = await servedModelDescriptions(
      [{ id: MODEL, ownerId, field: 'description', text: TEXT }],
      {
        browsingLevel: 31,
        reportListed: { userId: undefined, seesReportListed: false, ownerSeesReportListed: true },
      },
      { ignoreRawFlag: true }
    );
    return [OWN_ROW, SHARED_ROW, PREV_ISSUED].filter((key) => served!.includes(key));
  };
  const owners = async () =>
    Object.fromEntries(
      (
        await sql<{ url: string; userId: number }>(`SELECT url, "userId" FROM "Image" ORDER BY url`)
      ).map((r) => [r.url, r.userId])
    );
  const linked = async () =>
    (
      await sql<{ url: string }>(
        `SELECT i.url FROM "ImageConnection" ic JOIN "Image" i ON i.id = ic."imageId"
         WHERE ic."entityType" = 'Model' AND ic."entityId" = ${MODEL} ORDER BY 1`
      )
    ).map((r) => r.url);

  describe('on a transfer', () => {
    beforeEach(async () => {
      // Linked while the previous owner held it; ModelSfw and the article share count too.
      await h.pg.exec(`
        INSERT INTO "Model" (id, "userId", "nsfwLevel", description) VALUES (${MODEL}, ${OWNER}, 1, '${TEXT}');
        INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "postId") VALUES
          (33, 'in-a-post', ${OWNER}, 'Scanned', 1, 70);
        INSERT INTO "ImageConnection" VALUES
          (31, ${MODEL}, 'Model'), (31, ${MODEL}, 'ModelSfw'), (32, ${MODEL}, 'Model'), (33, ${MODEL}, 'Model');
      `);
    });

    it('moves the rows used only by the description, not one shared or in a post', async () => {
      const { descriptionImagesMovingWith } = await import(
        '~/server/services/model-description-images.service'
      );
      expect(await descriptionImagesMovingWith([MODEL])).toEqual([31]);
    });

    // A row the previous owner is held to account for stays theirs; the clean row 31 still moves.
    it.each([
      [
        'blocked',
        `INSERT INTO "Image" (id, url, "userId", ingestion) VALUES (941, 'held', ${OWNER}, 'Blocked')`,
      ],
      [
        'awaiting review',
        `INSERT INTO "Image" (id, url, "userId", ingestion, "needsReview") VALUES (941, 'held', ${OWNER}, 'Scanned', 'minor')`,
      ],
      [
        'on a CSAM report',
        `INSERT INTO "Image" (id, url, "userId", ingestion) VALUES (941, 'held', ${OWNER}, 'Scanned');
         INSERT INTO "CsamReport" (images) VALUES ('[{"id": 941}]')`,
      ],
    ])('leaves a description row that is %s with the previous owner', async (_, insert) => {
      const { descriptionImagesMovingWith } = await import(
        '~/server/services/model-description-images.service'
      );
      await h.pg.exec(`${insert}; INSERT INTO "ImageConnection" VALUES (941, ${MODEL}, 'Model');`);
      expect(await descriptionImagesMovingWith([MODEL])).toEqual([31]);
    });

    describe('with its post images', () => {
      const transfer = { modelIds: [MODEL], postIds: [70], sourceUserIds: [OWNER] };
      const moveImages = async (imageIds: number[]) => {
        const { moveOwnerStatements } = await import('~/server/services/content-owner');
        const { imagesMovingWithSql } = await import('~/server/services/model-transfer-images');
        const { dbWrite } = await import('~/server/db/client');
        const [, images] = moveOwnerStatements(dbWrite, {
          postIds: [],
          imageIds,
          userId: NEW_OWNER,
          imagesWhere: imagesMovingWithSql(transfer),
        });
        await images;
      };

      it('moves a clean post image and leaves a blocked one with the previous owner', async () => {
        const { imagesMovingWith } = await import('~/server/services/model-transfer-images');
        await h.pg.exec(
          `INSERT INTO "Image" (id, url, "userId", ingestion, "postId") VALUES (942, 'held-in-post', ${OWNER}, 'Blocked', 70)`
        );
        const ids = await imagesMovingWith(transfer);
        expect(ids.sort()).toEqual([31, 33]);

        await moveImages(ids);
        expect(await owners()).toMatchObject({
          'in-a-post': NEW_OWNER,
          'held-in-post': OWNER,
          [OWN_ROW]: NEW_OWNER,
          [SHARED_ROW]: OWNER,
        });
      });

      it('keeps a row held after the read, in the owner write', async () => {
        const { imagesMovingWith } = await import('~/server/services/model-transfer-images');
        const ids = await imagesMovingWith(transfer);
        expect(ids.sort()).toEqual([31, 33]);
        await h.pg.exec(`UPDATE "Image" SET "needsReview" = 'minor' WHERE id IN (31, 33)`);

        await moveImages(ids);
        expect(await owners()).toMatchObject({ 'in-a-post': OWNER, [OWN_ROW]: OWNER });
      });
    });

    it('serves a reader the moved row after the owner write, and not before (control)', async () => {
      const { descriptionImagesMovingWith } = await import(
        '~/server/services/model-description-images.service'
      );
      const ids = await descriptionImagesMovingWith([MODEL]);
      await h.pg.exec(`UPDATE "Model" SET "userId" = ${NEW_OWNER} WHERE id = ${MODEL}`);
      expect(await servedTo(NEW_OWNER)).toEqual([]);

      await h.pg.query(`UPDATE "Image" SET "userId" = $1 WHERE id = ANY($2::int[])`, [
        NEW_OWNER,
        ids,
      ]);
      expect(await servedTo(NEW_OWNER)).toEqual([OWN_ROW]);
    });
  });

  describe('by the backfill', () => {
    /**
     * Created by OWNER and transferred to NEW_OWNER on record; or, `preHistory`, held by NEW_OWNER
     * since the baseline, so a transfer before it is not on record.
     */
    async function transferred({ preHistory = false } = {}) {
      await h.pg.exec(`
        INSERT INTO "Model" (id, "userId", "nsfwLevel", description) VALUES (${MODEL}, ${NEW_OWNER}, 1, '${TEXT}');
        INSERT INTO "ModelOwnership" ("modelId", "userId", reason) VALUES
          ${
            preHistory
              ? `(${MODEL}, ${NEW_OWNER}, 'baseline')`
              : `(${MODEL}, ${OWNER}, 'create'), (${MODEL}, ${NEW_OWNER}, 'transfer')`
          };
      `);
    }
    const backfill = (opts: { dryRun: boolean; reown: boolean }) => {
      const s = stats();
      return backfillModels([model3(NEW_OWNER)], { ...opts, map: new Map(), stats: s }).then(
        () => s
      );
    };

    it('refuses them without reown (control)', async () => {
      await transferred();
      const s = await backfill({ dryRun: false, reown: false });
      expect(s).toMatchObject({ refusedOtherOwner: 2, refusedIssuedToOthers: 1, reownedRows: 0 });
      expect(await linked()).toEqual([]);
      expect(await servedTo(NEW_OWNER)).toEqual([]);
    });

    it("gives the previous owner's rows to the owner and serves them; the shared row stays", async () => {
      await transferred();
      const dry = await backfill({ dryRun: true, reown: true });
      expect(await linked()).toEqual([]);
      const s = await backfill({ dryRun: false, reown: true });

      const expected = {
        reownedRows: 1,
        reownedIssued: 1,
        refusedOtherOwner: 1,
        refusedIssuedToOthers: 0,
        refusedOnPreHistoryModels: 0,
        connectionsCreated: 2,
      };
      expect(s).toMatchObject(expected);
      expect(dry).toMatchObject(expected);
      expect(await owners()).toEqual({
        [OWN_ROW]: NEW_OWNER,
        [PREV_ISSUED]: NEW_OWNER,
        [SHARED_ROW]: OWNER,
      });
      expect(await linked()).toEqual([OWN_ROW, PREV_ISSUED].sort());
      // PREV_ISSUED's new row is Pending, so not yet served.
      expect(await servedTo(NEW_OWNER)).toEqual([OWN_ROW]);
    });

    it('leaves a model whose record starts at the baseline refused, and counts it', async () => {
      await transferred({ preHistory: true });
      const s = await backfill({ dryRun: false, reown: true });
      expect(s).toMatchObject({
        reownedRows: 0,
        reownedIssued: 0,
        refusedOtherOwner: 2,
        refusedIssuedToOthers: 1,
        refusedOnPreHistoryModels: 3,
      });
      expect(await owners()).toEqual({ [OWN_ROW]: OWNER, [SHARED_ROW]: OWNER });
    });

    it('a rollback gives the row back', async () => {
      await transferred();
      await backfill({ dryRun: false, reown: true });
      const result = await rollbackModels({ start: MODEL, end: MODEL, dryRun: false });
      expect(result).toMatchObject({ reowned: 1, rowsGivenBack: 1 });
      expect((await owners())[OWN_ROW]).toBe(OWNER);
      expect(await linked()).toEqual([]);
    });
  });
});
