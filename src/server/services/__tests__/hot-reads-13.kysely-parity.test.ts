import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prisma, PrismaClient } from '@prisma/client';
import { createKyselyClients } from '@civitai/db/kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadParitySchema } from '~/server/db/__tests__/parity-schema';
import { queryPrismaSql } from '~/server/db/prisma-sql-kysely';
import { imageResourcesQuery } from '~/server/redis/image-resources.sql';
import {
  entityAvailabilityStatement,
  userEntityAccessStatement,
} from '~/server/services/common.service';
import { contestCollectionItemsStatement } from '~/server/services/contest-collection-items.cache';
import { int4Only, runHotRead13 } from '~/server/services/hot-reads-13.reads';
import {
  getImageStatement,
  imageResourcesForImageStatement,
  imagesForModelVersionStatement,
} from '~/server/services/image.service';
import type { SessionUser } from '~/types/session';

/**
 * Parity gate for `kysely-hot-reads-13`: each statement the switch moves is run through BOTH
 * executors against the same rows, and the Kysely rows must equal Prisma's `toStrictEqual`, which
 * compares every value's JS type too (a `bigint` or `Prisma.Decimal` against a `number` fails). The
 * Prisma side is the statement as the off path builds it; the Kysely side as the on path does.
 *
 * The fixture (fixtures/hot-reads-13-parity-schema.sql) holds every relation these statements read
 * with every column typed as schema.full.prisma declares it. Rows use pairwise-distinct values,
 * ids near the top of int4, NULLs and JSON.
 *
 * Runs in CI: the `unit` job (and the PR tier's related tests) point
 * KYSELY_HOT_READS_13_PARITY_DATABASE_URL at their throwaway Postgres, and a test below fails if that
 * wiring is lost. Locally, KYSELY_PARITY_DATABASE_URL works too, and must point at a THROWAWAY
 * database: the suite drops and recreates the `hot_reads_13_parity` schema.
 */
const parityUrl =
  process.env.KYSELY_HOT_READS_13_PARITY_DATABASE_URL ?? process.env.KYSELY_PARITY_DATABASE_URL;
const SCHEMA = 'hot_reads_13_parity';

const here = dirname(fileURLToPath(import.meta.url));
const schemaStatements = loadParitySchema(resolve(here, 'fixtures/hot-reads-13-parity-schema.sql'));
// Dollar-quoted, so it cannot go through the fixture's split: taken from its source of truth.
const imageSortAtFunction = readFileSync(
  resolve(
    here,
    '../../../../packages/civitai-db-schema/prisma/programmability/image_post_triggers.sql'
  ),
  'utf8'
).match(/CREATE OR REPLACE FUNCTION image_sort_at\([\s\S]*?\$\$;/)?.[0];

// ONE connection, so the function created in beforeAll lands in the schema the session searches.
const withSchema = (url: string) => {
  const parsed = new URL(url);
  parsed.searchParams.set('schema', SCHEMA);
  parsed.searchParams.set('connection_limit', '1');
  return parsed.toString();
};

// Pairwise distinct, none equal to a count, a level or a size. The *_BIG ids sit near the top of
// int4.
const U_OWNER = 13101;
const U_VIEWER = 13102;
const U_BIG = 2147483001;
const M_PUB = 13201;
const M_BIG = 2147480001;
const MV_A = 13301;
const MV_BIG = 2147470001;
const P_A = 13401;
const I_A = 13501;
const I_BIG = 2147460001;
const I_NONE = 13599; // no row
const RR = 13601;
const C_CONTEST = 13701;
const C_OTHER = 13702;
const T_ONE = 13801;
const CI_A = 13901;
const CI_B = 13902;
const CI_OTHER = 13903;
const A_PRIVATE = 14001;
const B_PUBLIC = 14101;
const CP = 14201;
const CC = 14301;
const PAST_INT4 = 3_000_000_000;
const PHASH = '9007199254740993'; // past 2^53: a bigint a JS number cannot hold

const CREATED_AT = new Date('2026-03-04T05:06:07.008Z');
const SCANNED_AT = new Date('2026-03-04T05:16:07.123Z');
const PUBLISHED_AT = new Date('2026-04-05T06:07:08.009Z');
const VERSION_AT = new Date('2026-01-02T03:04:05.006Z');
const REVIEWED_AT = new Date('2026-05-06T07:08:09.010Z');

const ts = (date: Date) => `'${date.toISOString().replace('T', ' ').replace('Z', '')}'`;

type Row = Record<string, unknown>;
const sortRows = (rows: Row[], ...keys: string[]) =>
  [...rows].sort((a, b) => {
    for (const key of keys) {
      const d = Number(a[key]) - Number(b[key]);
      if (d) return d;
    }
    return 0;
  });

describe.skipIf(!parityUrl)('hot reads 13: Kysely returns exactly what Prisma returned', () => {
  const prisma = new PrismaClient({ datasourceUrl: parityUrl && withSchema(parityUrl) });
  // As the app's pools parse (`@civitai/db/kysely` registers the int8, numeric and timestamp
  // parsers), with the fixture's schema on the search path: the statements name bare relations.
  const { db: kysely } = createKyselyClients<Record<string, never>>({
    connectionString: parityUrl,
    singleClient: true,
    options: `-c search_path=${SCHEMA}`,
  });
  const t = (table: string) => `"${SCHEMA}"."${table}"`;
  const exec = (statement: string) => prisma.$executeRawUnsafe(statement);

  /** The off path's rows (Prisma) and the on path's (Kysely) for one statement each. */
  const both = async (offStatement: Prisma.Sql, onStatement: Prisma.Sql = offStatement) => ({
    viaPrisma: await prisma.$queryRaw<Row[]>(offStatement),
    viaKysely: await queryPrismaSql<Row>(kysely, onStatement),
  });

  beforeAll(async () => {
    for (const statement of schemaStatements) await exec(statement);
    if (!imageSortAtFunction)
      throw new Error('image_sort_at() not found in image_post_triggers.sql');
    await exec(imageSortAtFunction);

    await exec(`
      INSERT INTO ${t('User')} (id, username, image, "deletedAt", "profilePictureId") VALUES
        (${U_OWNER}, 'owner-user', 'https://img/owner', NULL, NULL),
        (${U_VIEWER}, 'viewer-user', NULL, NULL, NULL),
        (${U_BIG}, NULL, NULL, ${ts(CREATED_AT)}, NULL)
    `);
    await exec(`
      INSERT INTO ${t('Model')}
        (id, name, type, status, nsfw, "sfwName", "userId", poi, minor, availability, "nsfwLevel")
      VALUES
        (${M_PUB}, 'Published model', 'LORA', 'Published', false, 'Safe name', ${U_OWNER}, false, false, 'Public', 1),
        (${M_BIG}, 'Big model', 'Checkpoint', 'Published', true, NULL, ${U_OWNER}, false, false, 'Private', 28)
    `);
    await exec(`
      INSERT INTO ${t('ModelVersion')} (id, "modelId", name, "baseModel", "createdAt") VALUES
        (${MV_A}, ${M_PUB}, 'v-a', 'SDXL 1.0', ${ts(VERSION_AT)}),
        (${MV_BIG}, ${M_BIG}, 'v-big', 'Illustrious', ${ts(CREATED_AT)})
    `);
    // MV_BIG has no metrics row: the view's counts are NULL for it.
    await exec(`
      INSERT INTO ${t('ModelVersionMetric')}
        ("modelVersionId", timeframe, "thumbsUpCount", "thumbsDownCount", "downloadCount",
         "commentCount", rating, "ratingCount", "favoriteCount")
      VALUES
        (${MV_A}, 'AllTime', 1301, 7, 2147483000, 13, 4.25, 31, 37),
        (${MV_A}, 'Day', 1, 2, 3, 4, 1.5, 5, 6)
    `);
    await exec(`
      INSERT INTO ${t('Post')} (id, "userId", "modelVersionId", "publishedAt", availability) VALUES
        (${P_A}, ${U_OWNER}, ${MV_A}, ${ts(PUBLISHED_AT)}, 'Public')
    `);
    await exec(`
      INSERT INTO ${t('Image')}
        (id, "userId", "postId", name, url, hash, height, width, index, type, metadata, meta,
         "nsfwLevel", "tosViolation", minor, poi, "acceptableMinor", "modelRestricted", "hideMeta",
         ingestion, "needsReview", "blockedFor", "createdAt", "scannedAt", "mimeType", "pHash")
      VALUES
        (${I_A}, ${U_OWNER}, ${P_A}, 'a.png', 'url-a', 'hash-a', 512, 768, 0, 'image',
         '{"size": 11, "ratio": 1.5}', '{"prompt": "a cat", "extra": {"remixOfId": 2147000001}}',
         1, false, false, false, false, false, false,
         'Scanned', NULL, NULL, ${ts(CREATED_AT)}, ${ts(SCANNED_AT)}, 'image/png', ${PHASH}),
        (${I_BIG}, ${U_OWNER}, ${P_A}, NULL, 'url-big', NULL, NULL, NULL, 1, 'video',
         '{"duration": 3}', NULL,
         4, false, false, true, false, false, true,
         'Scanned', NULL, NULL, ${ts(SCANNED_AT)}, NULL, NULL, NULL)
    `);
    await exec(`
      INSERT INTO ${t('ImageResourceNew')} ("imageId", "modelVersionId", strength, detected) VALUES
        (${I_A}, ${MV_A}, 80, true), (${I_A}, ${MV_BIG}, NULL, false), (${I_BIG}, ${MV_A}, 100, NULL)
    `);
    await exec(`
      INSERT INTO ${t('ResourceReview')}
        (id, "modelId", "modelVersionId", rating, recommended, details, "userId", "createdAt")
      VALUES (${RR}, ${M_PUB}, ${MV_A}, 4, true, 'nice', ${U_OWNER}, ${ts(REVIEWED_AT)})
    `);
    await exec(`
      INSERT INTO ${t('ImageReaction')} (id, "imageId", "userId", reaction) VALUES
        (1, ${I_A}, ${U_VIEWER}, 'Like'), (2, ${I_A}, ${U_VIEWER}, 'Heart'), (3, ${I_A}, ${U_OWNER}, 'Cry')
    `);
    await exec(`
      INSERT INTO ${t('Collection')} (id, name, mode, metadata, availability, "userId") VALUES
        (${C_CONTEST}, 'Contest', 'Contest', '{"maxItemsPerUser": 3, "endsAt": "2026-12-01"}', 'Public', ${U_OWNER}),
        (${C_OTHER}, 'Folder', NULL, NULL, 'Private', ${U_BIG})
    `);
    await exec(`INSERT INTO ${t('Tag')} (id, name) VALUES (${T_ONE}, 'tag-one')`);
    await exec(`
      INSERT INTO ${t('CollectionItem')}
        (id, "collectionId", "imageId", "addedById", status, "tagId", "rejectionReason", "rejectionDetail")
      VALUES
        (${CI_A}, ${C_CONTEST}, ${I_A}, ${U_VIEWER}, 'ACCEPTED', ${T_ONE}, NULL, NULL),
        (${CI_B}, ${C_CONTEST}, ${I_BIG}, NULL, 'REJECTED', NULL, 'Quality', 'too dark'),
        (${CI_OTHER}, ${C_OTHER}, ${I_A}, ${U_OWNER}, 'ACCEPTED', NULL, NULL, NULL)
    `);
    await exec(`
      INSERT INTO ${t('CollectionItemScore')} ("collectionItemId", "userId", score) VALUES
        (${CI_A}, ${U_VIEWER}, 7), (${CI_A}, ${U_OWNER}, 3)
    `);
    await exec(`
      INSERT INTO ${t(
        'Article'
      )} (id, "userId", availability) VALUES (${A_PRIVATE}, ${U_OWNER}, 'Private')
    `);
    await exec(`
      INSERT INTO ${t(
        'Bounty'
      )} (id, "userId", availability) VALUES (${B_PUBLIC}, ${U_BIG}, 'Public')
    `);
    await exec(`INSERT INTO ${t('ComicProject')} (id, "userId") VALUES (${CP}, ${U_BIG})`);
    await exec(`
      INSERT INTO ${t(
        'ComicChapter'
      )} (id, "projectId", availability) VALUES (${CC}, ${CP}, 'EarlyAccess')
    `);
    await exec(`
      INSERT INTO ${t('EntityAccess')}
        ("accessToId", "accessToType", "accessorType", "accessorId", permissions, meta)
      VALUES
        (${MV_A}, 'ModelVersion', 'User', ${U_VIEWER}, 5, '{"note": "granted"}'),
        (${MV_BIG}, 'ModelVersion', 'User', ${U_VIEWER}, 0, '{"revocations": [{"at": "2026-01-01"}]}'),
        (${P_A}, 'Post', 'User', ${U_VIEWER}, 3, NULL),
        (${MV_A}, 'ModelVersion', 'User', ${U_OWNER}, 1, NULL)
    `);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await kysely.destroy();
  });

  // --- the instrument ---

  it('control: the comparison sees an int8 or numeric parsed differently', async () => {
    const statement = Prisma.sql`SELECT "pHash", 12.5::numeric(10, 2) AS fee FROM "Image" WHERE id = ${I_A}`;
    const { viaPrisma, viaKysely } = await both(statement);
    expect(typeof viaPrisma[0].pHash).toBe('bigint');
    expect(viaPrisma[0].pHash).toBe(BigInt(PHASH));
    expect(viaPrisma[0].fee).toBeInstanceOf(Prisma.Decimal);
    expect(typeof viaKysely[0].pHash).toBe('number');
    expect(typeof viaKysely[0].fee).toBe('number');
    expect(viaKysely).not.toStrictEqual(viaPrisma);
  });

  it('control: an untyped id past int4 fails on the pg pools, where the readers drop it', async () => {
    await expect(
      queryPrismaSql(kysely, contestCollectionItemsStatement([I_A, PAST_INT4]))
    ).rejects.toThrow(/out of range/);
    expect(int4Only([I_A, PAST_INT4, I_BIG, -1, 1.5])).toEqual([I_A, I_BIG, -1]);
  });

  it("control: the off path's version array fails on the pg pools, so the on path casts it", async () => {
    const offShape = imagesForModelVersionStatement({ modelVersionIds: [MV_A], kyselyOn: false });
    await expect(queryPrismaSql(kysely, offShape!)).rejects.toThrow(/integer = text/);
  });

  it("the off path's tag call sends what the reader sent before", async () => {
    const statement = getImageStatement({
      id: I_A,
      userId: U_VIEWER,
      isModerator: true,
      ownerSeesHeld: false,
      ownerReviewedBlocks: false,
    });
    const viaTag = await runHotRead13<Row>(prisma as never, statement, false, 'tag');
    const viaSql = await prisma.$queryRaw<Row[]>(statement);
    expect(viaTag).toHaveLength(1);
    expect(viaTag).toStrictEqual(viaSql);
  });

  // --- getImageResources (image.getResources) ---

  it.each([
    ['an image with two published resources, one with review and metrics', I_A],
    ['an image at the top of int4 whose resource has no review for its owner', I_BIG],
    ['no such image', I_NONE],
  ])('getImageResources, %s: both paths agree', async (_, id) => {
    const { viaPrisma, viaKysely } = await both(imageResourcesForImageStatement(id));
    expect(sortRows(viaKysely, 'modelVersionId')).toStrictEqual(
      sortRows(viaPrisma, 'modelVersionId')
    );
  });

  it('getImageResources: the rows, written out', async () => {
    const { viaKysely } = await both(imageResourcesForImageStatement(I_A));
    expect(sortRows(viaKysely, 'modelVersionId')).toStrictEqual([
      {
        imageId: I_A,
        reviewId: RR,
        reviewRating: 4,
        reviewDetails: 'nice',
        reviewCreatedAt: REVIEWED_AT,
        name: 'Published model - v-a',
        modelVersionId: MV_A,
        modelVersionName: 'v-a',
        modelVersionCreatedAt: VERSION_AT,
        modelId: M_PUB,
        modelName: 'Published model',
        modelThumbsUpCount: 1301,
        modelThumbsDownCount: 7,
        modelDownloadCount: 2147483000,
        modelCommentCount: 13,
        modelType: 'LORA',
        modelVersionBaseModel: 'SDXL 1.0',
        detected: true,
        sfwName: 'Safe name',
        modelNsfw: false,
      },
      {
        imageId: I_A,
        reviewId: null,
        reviewRating: null,
        reviewDetails: null,
        reviewCreatedAt: null,
        name: 'Big model - v-big',
        modelVersionId: MV_BIG,
        modelVersionName: 'v-big',
        modelVersionCreatedAt: CREATED_AT,
        modelId: M_BIG,
        modelName: 'Big model',
        modelThumbsUpCount: null,
        modelThumbsDownCount: null,
        modelDownloadCount: null,
        modelCommentCount: null,
        modelType: 'Checkpoint',
        modelVersionBaseModel: 'Illustrious',
        detected: false,
        sfwName: null,
        modelNsfw: true,
      },
    ]);
  });

  // --- imageResourcesCache's fill ---

  it('imageResourcesCache: both paths agree, in the statement order', async () => {
    const { viaPrisma, viaKysely } = await both(imageResourcesQuery([I_BIG, I_A, I_NONE]));
    expect(viaPrisma).toHaveLength(3);
    expect(viaKysely).toStrictEqual(viaPrisma);
    expect(viaKysely[0]).toStrictEqual({
      imageId: I_A,
      modelVersionId: MV_A,
      strength: 80,
      detected: true,
      modelId: M_PUB,
      modelName: 'Published model',
      modelType: 'LORA',
      versionName: 'v-a',
      baseModel: 'SDXL 1.0',
      poi: false,
      minor: false,
    });
  });

  it('imageResourcesCache: an id past int4, dropped on the on path, changes nothing', async () => {
    const asked = [I_A, PAST_INT4];
    const { viaPrisma, viaKysely } = await both(
      imageResourcesQuery(asked),
      imageResourcesQuery(int4Only(asked))
    );
    expect(viaPrisma).toHaveLength(2);
    expect(viaKysely).toStrictEqual(viaPrisma);
  });

  // --- queryContestCollectionItems ---

  it.each([
    ['two images with contest entries, one also in a folder', [I_A, I_BIG]],
    ['an image in no contest', [I_NONE]],
    ['an id past int4 beside a real one (dropped on the on path)', [I_A, PAST_INT4]],
  ])('contest entries, %s: both paths agree', async (_, ids) => {
    const { viaPrisma, viaKysely } = await both(
      contestCollectionItemsStatement(ids),
      contestCollectionItemsStatement(int4Only(ids))
    );
    expect(sortRows(viaKysely, 'id')).toStrictEqual(sortRows(viaPrisma, 'id'));
  });

  it('contest entries: the rows, written out', async () => {
    const { viaKysely } = await both(contestCollectionItemsStatement([I_A, I_BIG]));
    const rows = sortRows(viaKysely, 'id').map((row) => ({
      ...row,
      scores: [...(row.scores as { userId: number }[])].sort((a, b) => a.userId - b.userId),
    }));
    expect(rows).toStrictEqual([
      {
        id: CI_A,
        imageId: I_A,
        addedById: U_VIEWER,
        status: 'ACCEPTED',
        rejectionReason: null,
        rejectionDetail: null,
        tag: { id: T_ONE, name: 'tag-one' },
        collection: {
          id: C_CONTEST,
          name: 'Contest',
          metadata: { maxItemsPerUser: 3, endsAt: '2026-12-01' },
          mode: 'Contest',
        },
        scores: [
          { userId: U_OWNER, score: 3 },
          { userId: U_VIEWER, score: 7 },
        ],
      },
      {
        id: CI_B,
        imageId: I_BIG,
        addedById: null,
        status: 'REJECTED',
        rejectionReason: 'Quality',
        rejectionDetail: 'too dark',
        tag: null,
        collection: {
          id: C_CONTEST,
          name: 'Contest',
          metadata: { maxItemsPerUser: 3, endsAt: '2026-12-01' },
          mode: 'Contest',
        },
        scores: [],
      },
    ]);
  });

  // --- getImagesForModelVersion ---

  const moderator = { id: U_VIEWER, isModerator: true } as SessionUser;
  const owner = { id: U_OWNER, isModerator: false } as SessionUser;
  type IfmvArgs = Omit<Parameters<typeof imagesForModelVersionStatement>[0], 'kyselyOn'>;
  // The last value: the rows the case returns, so no case compares two empty lists by accident of
  // its fixture.
  it.each<[string, IfmvArgs, number]>([
    [
      "a moderator's pending read of both versions, with meta",
      {
        modelVersionIds: [MV_A, MV_BIG],
        imagesPerVersion: 20,
        include: ['meta'],
        user: moderator,
        pending: true,
        browsingLevel: 31,
      },
      2,
    ],
    [
      "the owner's pending read with every exclusion, ids past int4 among them",
      {
        modelVersionIds: [MV_A, PAST_INT4],
        imagesPerVersion: 20,
        excludedTagIds: [PAST_INT4],
        excludedIds: [PAST_INT4],
        excludedUserIds: [U_BIG],
        excludeMinor: true,
        user: owner,
        pending: true,
        browsingLevel: 31,
      },
      2,
    ],
    ['a signed-out read, one image per version', { modelVersionIds: [MV_A] }, 1],
    [
      "a signed-in viewer's model-page read (not pending), hiding a tag",
      {
        modelVersionIds: [MV_A, MV_BIG],
        imagesPerVersion: 20,
        excludedTagIds: [T_ONE],
        user: { id: U_VIEWER, isModerator: false } as SessionUser,
        browsingLevel: 31,
      },
      -1,
    ],
  ])('getImagesForModelVersion, %s: both paths agree', async (_, args, rows) => {
    const offShape = imagesForModelVersionStatement({ ...args, kyselyOn: false });
    const onShape = imagesForModelVersionStatement({ ...args, kyselyOn: true });
    const { viaPrisma, viaKysely } = await both(offShape!, onShape!);
    // -1: at least one row.
    if (rows < 0) expect(viaPrisma.length).toBeGreaterThan(0);
    else expect(viaPrisma).toHaveLength(rows);
    expect(viaKysely).toStrictEqual(viaPrisma);
  });

  it('getImagesForModelVersion: held to the asked image ids', async () => {
    const read = (imageIds: number[]) =>
      queryPrismaSql<Row>(
        kysely,
        imagesForModelVersionStatement({ modelVersionIds: [MV_A], imageIds, kyselyOn: true })!
      );
    expect((await read([I_A])).map((row) => row.id)).toEqual([I_A]);
    expect(await read([I_NONE])).toEqual([]);
  });

  it('getImagesForModelVersion: a row, written out', async () => {
    const onShape = imagesForModelVersionStatement({
      modelVersionIds: [MV_A],
      imagesPerVersion: 20,
      include: ['meta'],
      user: moderator,
      pending: true,
      browsingLevel: 31,
      kyselyOn: true,
    });
    const rows = await queryPrismaSql<Row>(kysely, onShape!);
    expect(rows[0]).toStrictEqual({
      id: I_A,
      userId: U_OWNER,
      name: 'a.png',
      url: 'url-a',
      nsfwLevel: 1,
      width: 768,
      height: 512,
      hash: 'hash-a',
      type: 'image',
      metadata: { size: 11, ratio: 1.5 },
      minor: false,
      poi: false,
      modelVersionId: MV_A,
      meta: { prompt: 'a cat', extra: { remixOfId: 2147000001 } },
      availability: 'Public',
      hasMeta: true,
      hasPositivePrompt: true,
      onSite: false,
      remixOfId: 2147000001,
    });
  });

  it('getImagesForModelVersion: no version id left on the on path reads nothing', () => {
    expect(
      imagesForModelVersionStatement({ modelVersionIds: [PAST_INT4], kyselyOn: true })
    ).toBeNull();
  });

  // --- hasEntityAccess ---

  it.each<[Parameters<typeof entityAvailabilityStatement>[0], number[]]>([
    ['Article', [A_PRIVATE, 14099]],
    ['Post', [P_A]],
    ['Model', [M_PUB, M_BIG]],
    ['Collection', [C_CONTEST, C_OTHER]],
    ['Bounty', [B_PUBLIC]],
    ['ComicChapter', [CC]],
  ])("hasEntityAccess' availability read, %s: both paths agree", async (type, ids) => {
    const { viaPrisma, viaKysely } = await both(
      entityAvailabilityStatement(type, [...ids, PAST_INT4]),
      entityAvailabilityStatement(type, int4Only([...ids, PAST_INT4]))
    );
    expect(viaPrisma.length).toBeGreaterThan(0);
    expect(sortRows(viaKysely, 'entityId')).toStrictEqual(sortRows(viaPrisma, 'entityId'));
  });

  it("hasEntityAccess' availability read: the rows, written out", async () => {
    const { viaKysely } = await both(entityAvailabilityStatement('ComicChapter', [CC]));
    expect(viaKysely).toStrictEqual([{ entityId: CC, userId: U_BIG, availability: 'EarlyAccess' }]);
  });

  it.each<[string, Parameters<typeof userEntityAccessStatement>[0]]>([
    [
      'model versions, a revoked row among them',
      { entityType: 'ModelVersion', entityIds: [MV_A, MV_BIG], userId: U_VIEWER },
    ],
    [
      'a post, checked against permissions',
      { entityType: 'Post', entityIds: [P_A], userId: U_VIEWER, permissions: 2 },
    ],
  ])("hasEntityAccess' access read, %s: both paths agree", async (_, args) => {
    const asked = [...args.entityIds, PAST_INT4];
    const { viaPrisma, viaKysely } = await both(
      userEntityAccessStatement({ ...args, entityIds: asked }),
      userEntityAccessStatement({ ...args, entityIds: int4Only(asked) })
    );
    expect(viaPrisma.length).toBeGreaterThan(0);
    expect(sortRows(viaKysely, 'entityId')).toStrictEqual(sortRows(viaPrisma, 'entityId'));
  });

  it("hasEntityAccess' access read: the rows, written out", async () => {
    const { viaKysely } = await both(
      userEntityAccessStatement({
        entityType: 'ModelVersion',
        entityIds: [MV_A, MV_BIG],
        userId: U_VIEWER,
      })
    );
    expect(sortRows(viaKysely, 'entityId')).toStrictEqual([
      { entityId: MV_A, hasAccess: true, permissions: 5, meta: { note: 'granted' } },
      {
        entityId: MV_BIG,
        hasAccess: false,
        permissions: 0,
        meta: { revocations: [{ at: '2026-01-01' }] },
      },
    ]);
  });

  // --- getImage ---

  type GetImageArgs = Parameters<typeof getImageStatement>[0];
  it.each<[string, GetImageArgs, number]>([
    [
      'a moderator, on an image with their reactions',
      {
        id: I_A,
        userId: U_VIEWER,
        isModerator: true,
        ownerSeesHeld: false,
        ownerReviewedBlocks: false,
      },
      1,
    ],
    [
      "the owner, with the image page's options",
      {
        id: I_BIG,
        userId: U_OWNER,
        ownerSeesHeld: true,
        shownReviewImageLevels: 1,
        ownerReviewedBlocks: true,
        seesReportListed: true,
      },
      1,
    ],
    ['signed out', { id: I_A, ownerSeesHeld: false, ownerReviewedBlocks: false }, 1],
    [
      'no such image',
      {
        id: I_NONE,
        userId: U_VIEWER,
        isModerator: true,
        ownerSeesHeld: false,
        ownerReviewedBlocks: false,
      },
      0,
    ],
  ])('getImage, %s: both paths agree', async (_, args, rows) => {
    const { viaPrisma, viaKysely } = await both(getImageStatement(args));
    expect(viaPrisma).toHaveLength(rows);
    expect(viaKysely).toStrictEqual(viaPrisma);
  });

  it('getImage: the row, written out', async () => {
    const { viaKysely } = await both(
      getImageStatement({
        id: I_A,
        userId: U_VIEWER,
        isModerator: true,
        ownerSeesHeld: false,
        ownerReviewedBlocks: false,
      })
    );
    const [row] = viaKysely;
    expect({ ...row, reactions: [...(row.reactions as string[])].sort() }).toStrictEqual({
      id: I_A,
      name: 'a.png',
      url: 'url-a',
      height: 512,
      width: 768,
      index: 0,
      hash: 'hash-a',
      hideMeta: false,
      createdAt: CREATED_AT,
      mimeType: 'image/png',
      scannedAt: SCANNED_AT,
      needsReview: null,
      postId: P_A,
      ingestion: 'Scanned',
      blockedFor: null,
      type: 'image',
      metadata: { size: 11, ratio: 1.5 },
      nsfwLevel: 1,
      reviewId: null,
      dealId: null,
      sellerId: null,
      minor: false,
      poi: false,
      acceptableMinor: false,
      restricted: false,
      hasMeta: true,
      hasPositivePrompt: true,
      onSite: false,
      remixOfId: 2147000001,
      userId: U_OWNER,
      username: 'owner-user',
      userImage: 'https://img/owner',
      deletedAt: null,
      profilePictureId: null,
      availability: 'Public',
      publishedAt: PUBLISHED_AT,
      reactions: ['Heart', 'Like'],
    });
  });
});

// GitHub Actions only: the jobs there are wired with the database.
it.runIf(process.env.GITHUB_ACTIONS === 'true')('runs in CI: the parity database is wired', () => {
  expect(parityUrl).toBeTruthy();
});
