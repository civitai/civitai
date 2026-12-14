import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { dataForModelsCache } from '~/server/redis/caches';
import { faceLossNotice, faceLossRescan } from '~/server/services/model-com-face-recheck.service';
import { migrateResourceToCollection } from '~/server/services/model.service';

/**
 * Splitting a model into a collection INSERTs a model per extra version, and the Model trigger
 * fires on UPDATE only, so nothing queues a level recompute for the new models. The split has to
 * run the rollups itself. The rollup SQL runs here against a Postgres stand-in that the mocked
 * creates write into, so the test reads the levels the real statements leave.
 */

const OWNER = 7;
const SOURCE = 1;
const VERSIONS = [10, 11, 12];

let db: PGlite;

async function seed({
  sfwCoverOnVersion,
  meta = {},
  description = null,
}: {
  sfwCoverOnVersion?: number;
  meta?: Record<string, unknown>;
  description?: string | null;
} = {}) {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int, nsfw boolean, "nsfwLevel" int,
      "sfwName" text, "sfwCoverImageId" int);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int, status text, "nsfwLevel" int);
    CREATE TABLE "Post" (id int PRIMARY KEY, "modelVersionId" int, "userId" int,
      "publishedAt" timestamp);
    CREATE TABLE "Image" (id int PRIMARY KEY, "postId" int, "nsfwLevel" int, index int,
      "needsReview" text, "acceptableMinor" boolean DEFAULT false,
      "tosViolation" boolean DEFAULT false, ingestion text DEFAULT 'Scanned');
    CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
  `);
  // A mature model whose versions still hold the PG level of their images.
  await db.query(`INSERT INTO "Model" VALUES ($1, $2, true, 61, NULL, NULL)`, [SOURCE, OWNER]);
  for (const v of VERSIONS) {
    await db.query(`INSERT INTO "ModelVersion" VALUES ($1, $2, 'Published', 1)`, [v, SOURCE]);
    await db.query(`INSERT INTO "Post" VALUES ($1, $1, $2, now())`, [v, OWNER]);
    await db.query(`INSERT INTO "Image" (id, "postId", "nsfwLevel", index) VALUES ($1, $1, 1, 0)`, [
      v,
    ]);
  }

  const face = sfwCoverOnVersion
    ? { sfwName: 'Safe name', sfwDescription: 'Safe text', sfwCoverImageId: sfwCoverOnVersion }
    : { sfwName: null, sfwDescription: null, sfwCoverImageId: null };
  vi.mocked(dbMock.dbRead.model.findUnique).mockResolvedValue({
    id: SOURCE,
    name: 'Model',
    userId: OWNER,
    status: 'Published',
    locked: false,
    mode: null,
    tosViolation: false,
    nsfw: true,
    nsfwLevel: 61,
    meta,
    gallerySettings: null,
    description,
    ...face,
    modelVersions: VERSIONS.map((id) => ({
      id,
      name: `v${id}`,
      status: 'Published',
      nsfwLevel: 1,
    })),
    tagsOnModels: [],
    licenses: [],
    resourceReviews: [],
  } as never);
  // Each version's image is on that version's post, so image id = version id.
  vi.mocked(dbMock.dbRead.image.findUnique).mockImplementation((async ({
    where,
  }: {
    where: { id: number };
  }) => ({ post: { modelVersionId: where.id } })) as never);

  let created = 100;
  vi.mocked(dbMock.dbWrite.model.create).mockImplementation((async ({
    data,
  }: {
    data: Prisma.ModelUncheckedCreateInput & { modelVersions: { connect: { id: number } } };
  }) => {
    const id = ++created;
    await db.query(`INSERT INTO "Model" VALUES ($1, $2, $3, $4, $5, $6)`, [
      id,
      data.userId,
      data.nsfw,
      data.nsfwLevel,
      data.sfwName ?? null,
      data.sfwCoverImageId ?? null,
    ]);
    await db.query(`UPDATE "ModelVersion" SET "modelId" = $1 WHERE id = $2`, [
      id,
      data.modelVersions.connect.id,
    ]);
    return { id };
  }) as never);
  vi.mocked(dbMock.dbWrite.collection.create).mockResolvedValue({ id: 5 } as never);
  vi.mocked(dbMock.dbWrite.$transaction).mockImplementationOnce((async (
    fn: (client: unknown) => unknown
  ) => fn(dbMock.dbWrite)) as never);
  vi.mocked(dbMock.dbWrite.model.update).mockResolvedValue({ id: SOURCE, userId: OWNER } as never);
  vi.mocked(dbMock.dbRead.model.findFirst).mockResolvedValue({
    id: SOURCE,
    userId: OWNER,
    minor: false,
    sfwOnly: false,
    gallerySettings: null,
  } as never);

  // The level rollups run against the stand-in; every other raw statement is not under test.
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation((async (sql: Prisma.Sql) => {
    if (!/UPDATE "Model(Version)?" (m|mv)\s+SET "nsfwLevel"/.test(sql.text)) return [];
    const { rows } = await db.query(sql.text, sql.values);
    return rows;
  }) as never);
}

async function levels() {
  const models = await db.query<{ id: number; nsfwLevel: number }>(
    `SELECT id, "nsfwLevel" FROM "Model" ORDER BY id`
  );
  const versions = await db.query<{ id: number; nsfwLevel: number }>(
    `SELECT id, "nsfwLevel" FROM "ModelVersion" ORDER BY id`
  );
  return { models: models.rows, versions: versions.rows };
}

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
});
afterEach(async () => {
  await db?.close();
});

describe('migrateResourceToCollection nsfw levels', () => {
  it('leaves every model and version of a mature source at the mature level', async () => {
    await seed();

    await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);

    expect(await levels()).toEqual({
      models: [
        { id: SOURCE, nsfwLevel: 60 },
        { id: 101, nsfwLevel: 60 },
        { id: 102, nsfwLevel: 60 },
      ],
      versions: VERSIONS.map((id) => ({ id, nsfwLevel: 60 })),
    });
  });

  it('gives the civitai.com face only to the model holding its cover', async () => {
    await seed({ sfwCoverOnVersion: 11 });

    await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);

    const created = vi.mocked(dbMock.dbWrite.model.create).mock.calls.map(([args]) => {
      const { data } = args as { data: Prisma.ModelUncheckedCreateInput };
      return [data.sfwName ?? null, data.sfwDescription ?? null, data.sfwCoverImageId ?? null];
    });
    expect(created).toEqual([
      ['Safe name', 'Safe text', 11],
      [null, null, null],
    ]);
    // The source no longer holds the cover's version, so its face moves with it.
    const sourceUpdate = vi
      .mocked(dbMock.dbWrite.model.update)
      .mock.calls.map(([args]) => (args as { where: { id: number }; data: object }).data)
      .find((data) => 'name' in data);
    expect(sourceUpdate).toMatchObject({
      sfwName: null,
      sfwDescription: null,
      sfwCoverImageId: null,
    });
  });

  it("connects the copied description's images to each new model", async () => {
    const key = '66666666-6666-4666-8666-666666666666';
    await seed({
      description: `<p><img src="https://image.civitai.com/x/${key}/original=true" /></p>`,
    });
    vi.mocked(dbMock.dbWrite.image.findMany).mockResolvedValue([
      { id: 900, url: key, ingestion: 'Scanned', userId: OWNER },
    ] as never);

    await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);

    const connected = vi
      .mocked(dbMock.dbWrite.imageConnection.upsert)
      .mock.calls.map(([args]) => (args as { create: object }).create);
    expect(connected).toEqual([
      { imageId: 900, entityType: 'Model', entityId: 101 },
      { imageId: 900, entityType: 'Model', entityId: 102 },
    ]);
  });

  it('keeps the face on the source when the cover stays with it', async () => {
    await seed({ sfwCoverOnVersion: 10 });

    await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);

    const created = vi
      .mocked(dbMock.dbWrite.model.create)
      .mock.calls.map(([args]) => (args as { data: Prisma.ModelUncheckedCreateInput }).data);
    expect(created.map((data) => data.sfwName ?? null)).toEqual([null, null]);
    expect(created.map((data) => data.sfwCoverImageId ?? null)).toEqual([null, null]);
    const sourceUpdate = vi
      .mocked(dbMock.dbWrite.model.update)
      .mock.calls.map(([args]) => (args as { data: object }).data)
      .find((data) => 'name' in data);
    expect(sourceUpdate).not.toHaveProperty('sfwName');
  });
});

describe('migrateResourceToCollection and a .com face the text scan relied on', () => {
  const realLoad = faceLossRescan.loadSubmit;
  const rescans = vi.fn();
  const held = { comFaceHeldVerdict: { at: '2026-11-20T00:00:00Z', level: 16 } };
  beforeEach(() => {
    faceLossRescan.loadSubmit = (async () => ({ scanEntityInBackground: rescans })) as never;
  });
  afterEach(() => {
    faceLossRescan.loadSubmit = realLoad;
  });
  /** The models the held verdict was applied to, in the split's own transaction. */
  const heldApplied = () =>
    vi
      .mocked(dbMock.dbWrite.$executeRaw)
      .mock.calls.filter(
        ([strings]) =>
          Array.isArray(strings) &&
          (strings as readonly string[]).join('?').includes('SET nsfw = TRUE')
      )
      .map((call) => call.find((v, i) => i > 0 && typeof v === 'number' && v > 0));
  const forced = () =>
    rescans.mock.calls
      .filter(([args]) => args.force === true)
      .map(([args]) => args.entityId)
      .sort();

  it('rates and force-rescans every model left without the face when it moves off the source', async () => {
    await seed({ sfwCoverOnVersion: 11, meta: held });
    await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);
    // 101 holds the cover's version; 102 and the source lose the face.
    expect(heldApplied().sort()).toEqual([SOURCE, 102]);
    expect(forced()).toEqual([SOURCE, 102]);
  });

  it('rates and force-rescans the new models when the face stays on the source', async () => {
    await seed({ sfwCoverOnVersion: 10, meta: held });
    await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);
    expect(heldApplied().sort()).toEqual([101, 102]);
    expect(forced()).toEqual([101, 102]);
  });

  it('forces nothing for a source with no face (control)', async () => {
    await seed();
    await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);
    expect(heldApplied()).toEqual([]);
    expect(forced()).toEqual([]);
  });

  describe("the owners' rating notices", () => {
    const realSend = faceLossNotice.send;
    const send = vi.fn();
    let refresh: ReturnType<typeof vi.spyOn> | undefined;
    afterEach(() => {
      faceLossNotice.send = realSend;
      refresh?.mockRestore();
      refresh = undefined;
    });
    /** The held verdict as the split's transaction reads it before spending it. */
    function readsHeld() {
      const levelRollups = vi.mocked(dbMock.dbWrite.$queryRaw).getMockImplementation() as
        | ((...args: unknown[]) => unknown)
        | undefined;
      vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation((async (
        sql: unknown,
        ...values: unknown[]
      ) =>
        Array.isArray(sql) &&
        (sql as readonly string[]).join('?').includes('SELECT m.name, m."userId", m.meta')
          ? [{ name: 'Split', userId: OWNER, meta: { comFaceHeldVerdict: { at: 'h', level: 16 } } }]
          : levelRollups?.(sql, ...values)) as never);
    }

    it('sends them once, after the level refresh and the cache busts', async () => {
      await seed({ sfwCoverOnVersion: 11, meta: held });
      readsHeld();
      // The held-verdict flip writes its row (the raw writes are not under test here).
      vi.mocked(dbMock.dbWrite.$executeRaw).mockResolvedValue(1 as never);
      const spy = vi.spyOn(dataForModelsCache, 'refresh');
      refresh = spy;
      let atSend: { levels: unknown; busted: boolean } | undefined;
      send.mockReset().mockImplementation(async () => {
        atSend = { levels: (await levels()).models, busted: spy.mock.calls.length > 0 };
      });
      faceLossNotice.send = send as never;

      await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toHaveLength(2);
      expect(atSend?.busted).toBe(true);
      // The levels the notices follow are the ones the split's refresh left.
      expect(atSend?.levels).toEqual((await levels()).models);
    });

    it('sends none when no model was rated (control)', async () => {
      await seed();
      send.mockReset();
      faceLossNotice.send = send as never;
      await migrateResourceToCollection({ id: SOURCE, collectionName: 'c' } as never);
      expect(send).not.toHaveBeenCalled();
    });
  });
});
