import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prisma, PrismaClient } from '@prisma/client';
import { createKyselyClients } from '@civitai/db/kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadParitySchema } from '~/server/db/__tests__/parity-schema';
import { queryPrismaSql } from '~/server/db/prisma-sql-kysely';
import {
  entityCosmeticStatement,
  entityEventDecorationStatement,
  userContentCountStatements,
} from '~/server/redis/caches';
import { collectionPermissionsStatement } from '~/server/services/collection.service';
import { runHotRead13 } from '~/server/services/hot-reads-13.reads';
import { modelPaidAccessGatesStatement } from '~/server/services/paid-access.service';
import { stickerBalancesStatement } from '~/server/services/sticker.service';
import { CosmeticEntity } from '~/shared/utils/prisma/enums';

/**
 * Parity gate for `kysely-hot-reads-14`: each statement the switch moves is run through BOTH
 * executors against the same rows, and the Kysely rows must equal Prisma's `toStrictEqual`, which
 * compares every value's JS type too (a `bigint` or `Prisma.Decimal` against a `number`, or an enum
 * array's raw `{a,b}` literal against a string array, fails). The Prisma side is the statement as
 * the off path builds it; the Kysely side as the on path does.
 *
 * The fixture (fixtures/hot-reads-14-parity-schema.sql) holds every relation these statements read
 * with every column typed as schema.full.prisma declares it. Rows use pairwise-distinct ids, ids
 * near the top of int4, NULLs and JSON.
 *
 * Runs in CI: the `unit` job points KYSELY_HOT_READS_14_PARITY_DATABASE_URL at its throwaway
 * Postgres, and a test below fails if that wiring is lost. Locally, KYSELY_PARITY_DATABASE_URL
 * works too, and must point at a THROWAWAY database: the suite drops and recreates the
 * `hot_reads_14_parity` schema.
 */
const parityUrl =
  process.env.KYSELY_HOT_READS_14_PARITY_DATABASE_URL ?? process.env.KYSELY_PARITY_DATABASE_URL;
const SCHEMA = 'hot_reads_14_parity';

const here = dirname(fileURLToPath(import.meta.url));
const schemaStatements = loadParitySchema(resolve(here, 'fixtures/hot-reads-14-parity-schema.sql'));
// Dollar-quoted, so it cannot go through the fixture's split: taken from its source of truth.
const iifFunction = readFileSync(
  resolve(here, '../../../../packages/civitai-db-schema/prisma/programmability/IIF.sql'),
  'utf8'
);

// ONE connection, so the function created in beforeAll lands in the schema the session searches.
const withSchema = (url: string) => {
  const parsed = new URL(url);
  parsed.searchParams.set('schema', SCHEMA);
  parsed.searchParams.set('connection_limit', '1');
  return parsed.toString();
};

// Pairwise distinct, none equal to a count, a level or a balance. The *_BIG ids sit near the top
// of int4.
const U_A = 14101;
const U_B = 14102;
const U_BIG = 2147483101;
const U_NONE = 14199; // owns nothing
const M_A = 14201;
const M_B = 14202;
const M_BIG = 2147480101;
const MV_A1 = 14301;
const MV_A2 = 14302;
const MV_B = 14303;
const MV_BIG = 2147470101;
const P_A = 14401;
const P_B = 14402;
const P_DRAFT = 14403;
const I_A = 14501;
const I_B = 14502;
const I_C = 14503;
const I_BIG = 2147460101;
const COS_FRAME = 14601;
const COS_HAT = 14602;
const COS_STICKER_A = 14603;
const COS_STICKER_B = 14604;
const C_PUBLIC = 14701;
const C_PRIVATE = 14702;
const C_BIG = 2147450101;
const C_NONE = 14799; // no row
const PAST_INT4 = 3_000_000_000;

const ENDS_AT = new Date('2099-03-04T05:06:07.008Z');
const PAST = new Date('2026-01-02T03:04:05.006Z');
const OBTAINED_1 = new Date('2026-02-03T04:05:06.007Z');
const OBTAINED_2 = new Date('2026-03-04T05:06:07.009Z');
const ARCHIVED_AT = new Date('2026-04-05T06:07:08.010Z');

const ts = (date: Date) => `'${date.toISOString().replace('T', ' ').replace('Z', '')}'`;

type Row = Record<string, unknown>;
const byKey =
  (...keys: string[]) =>
  (rows: Row[]) =>
    [...rows].sort((a, b) => {
      for (const key of keys) {
        const d = Number(a[key]) - Number(b[key]);
        if (d) return d;
      }
      return 0;
    });

describe.skipIf(!parityUrl)('hot reads 14: Kysely returns exactly what Prisma returned', () => {
  const prisma = new PrismaClient({ datasourceUrl: parityUrl && withSchema(parityUrl) });
  // As the app's pools parse (`@civitai/db/kysely` registers the int8, numeric and timestamp
  // parsers, NOT the enum-array ones: those need `registerEnumArrayTypeParsers`, which this suite
  // does not run), with the fixture's schema on the search path.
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
    await exec(iifFunction);

    // Levels: 1 is in the sfw and public flags, 16 in neither.
    await exec(`
      INSERT INTO ${t('Model')} (id, name, "userId", status, availability, mode, "nsfwLevel") VALUES
        (${M_A}, 'model-a', ${U_A}, 'Published', 'Public', NULL, 1),
        (${M_B}, 'model-b', ${U_A}, 'Published', 'Public', 'Archived', 1),
        (${M_BIG}, 'model-big', ${U_BIG}, 'Published', 'Public', NULL, 16)
    `);
    await exec(`
      INSERT INTO ${t('ModelVersion')} (id, "modelId", name, status) VALUES
        (${MV_A1}, ${M_A}, 'v-a1', 'Published'),
        (${MV_A2}, ${M_A}, 'v-a2', 'Published'),
        (${MV_B}, ${M_B}, 'v-b', 'Draft'),
        (${MV_BIG}, ${M_BIG}, 'v-big', 'Published')
    `);
    await exec(`
      INSERT INTO ${t('PaidAccess')} ("entityType", "entityId", "ownerId", "endsAt", terms) VALUES
        ('ModelVersion', ${MV_A1}, ${U_A}, ${ts(ENDS_AT)}, '{"price": 500}'),
        ('ModelVersion', ${MV_A2}, ${U_A}, NULL, '{"price": 700}'),
        ('ModelVersion', ${MV_B}, ${U_A}, NULL, NULL),
        ('ModelVersion', ${MV_BIG}, ${U_BIG}, ${ts(PAST)}, NULL)
    `);
    await exec(`
      INSERT INTO ${t('Post')} (id, "userId", "publishedAt", availability, "nsfwLevel") VALUES
        (${P_A}, ${U_A}, ${ts(PAST)}, 'Public', 1),
        (${P_B}, ${U_BIG}, ${ts(PAST)}, 'Public', 16),
        (${P_DRAFT}, ${U_A}, NULL, 'Public', 1)
    `);
    await exec(`
      INSERT INTO ${t('Image')}
        (id, "userId", "postId", url, type, ingestion, "needsReview", "nsfwLevel")
      VALUES
        (${I_A}, ${U_A}, ${P_A}, 'url-a', 'image', 'Scanned', NULL, 1),
        (${I_B}, ${U_A}, ${P_A}, 'url-b', 'video', 'Scanned', NULL, 1),
        (${I_C}, ${U_A}, ${P_DRAFT}, 'url-c', 'audio', 'Scanned', NULL, 1),
        (${I_BIG}, ${U_BIG}, ${P_B}, 'url-big', 'audio', 'Scanned', NULL, 16)
    `);
    await exec(`
      INSERT INTO ${t(
        'Model3D'
      )} (id, "userId", status, "deletedAt", availability, "nsfwLevel") VALUES
        (14801, ${U_A}, 'Published', NULL, 'Public', 1),
        (14802, ${U_BIG}, 'Published', NULL, 'Public', 16)
    `);
    await exec(`
      INSERT INTO ${t(
        'Article'
      )} (id, "userId", "publishedAt", availability, status, "nsfwLevel") VALUES
        (14901, ${U_A}, ${ts(PAST)}, 'Public', 'Published', 1),
        (14902, ${U_BIG}, ${ts(PAST)}, 'Public', 'Published', 16)
    `);
    await exec(`
      INSERT INTO ${t('Bounty')} (id, "userId", "startsAt", availability, "nsfwLevel") VALUES
        (15001, ${U_A}, ${ts(PAST)}, 'Public', 1),
        (15002, ${U_BIG}, ${ts(PAST)}, 'Public', 16)
    `);
    await exec(`
      INSERT INTO ${t('BountyEntry')} (id, "userId", "bountyId") VALUES
        (15101, ${U_A}, 15001), (15102, ${U_A}, 15002), (15103, ${U_BIG}, 15001)
    `);
    await exec(`
      INSERT INTO ${t('Collection')}
        (id, name, "userId", read, write, type, mode, availability, "nsfwLevel",
         "collaborationDisabledAt", "archivedAt")
      VALUES
        (${C_PUBLIC}, 'public', ${U_A}, 'Public', 'Review', 'Image', 'Contest', 'Public', 1, NULL, NULL),
        (${C_PRIVATE}, 'private', ${U_A}, 'Private', 'Private', NULL, NULL, 'Private', 1, ${ts(
      PAST
    )}, ${ts(ARCHIVED_AT)}),
        (${C_BIG}, 'big', ${U_BIG}, 'Public', 'Public', 'Model', NULL, 'Public', 16, NULL, NULL)
    `);
    await exec(`
      INSERT INTO ${t('CollectionContributor')} ("collectionId", "userId", permissions) VALUES
        (${C_PUBLIC}, ${U_B}, '{VIEW,ADD_REVIEW}'),
        (${C_PRIVATE}, ${U_B}, '{}'),
        (${C_BIG}, ${U_B}, NULL)
    `);
    await exec(`
      INSERT INTO ${t('CollectionInvite')} (id, "collectionId", "userId", status) VALUES
        (15201, ${C_PUBLIC}, ${U_B}, 'Accepted'),
        (15202, ${C_PRIVATE}, ${U_B}, 'Pending')
    `);
    await exec(`
      INSERT INTO ${t('ComicProject')} (id, "userId", status, "nsfwLevel") VALUES
        (15301, ${U_A}, 'Active', 1), (15302, ${U_BIG}, 'Active', 16)
    `);
    await exec(`
      INSERT INTO ${t('ComicChapter')} (id, "projectId", status) VALUES
        (15401, 15301, 'Published'), (15402, 15302, 'Published')
    `);
    // A review by someone else on U_A's model, and one by U_BIG on its own (which does not count).
    await exec(`
      INSERT INTO ${t(
        'ResourceReview'
      )} (id, "modelId", "modelVersionId", "userId", "postId") VALUES
        (15501, ${M_A}, ${MV_A1}, ${U_B}, NULL),
        (15502, ${M_BIG}, ${MV_BIG}, ${U_BIG}, NULL)
    `);
    await exec(`
      INSERT INTO ${t('Cosmetic')} (id, name, type, data, "createdById") VALUES
        (${COS_FRAME}, 'frame', 'ContentDecoration', '{"url": "frame.png", "lights": 3}', ${U_B}),
        (${COS_HAT}, 'hat', 'ContentDecoration', '{"event": "holiday", "url": "hat.png"}', NULL),
        (${COS_STICKER_A}, 'sticker-a', 'Sticker', '{}', NULL),
        (${COS_STICKER_B}, 'sticker-b', 'Sticker', NULL, NULL)
    `);
    await exec(`
      INSERT INTO ${t('UserCosmetic')}
        ("userId", "cosmeticId", "obtainedAt", data, "claimKey", "equippedToId", "equippedToType",
         remaining)
      VALUES
        (${U_A}, ${COS_FRAME}, ${ts(
      OBTAINED_1
    )}, '{"lights": {"color": "red"}}', 'k1', ${I_A}, 'Image', NULL),
        (${U_A}, ${COS_HAT}, ${ts(OBTAINED_1)}, NULL, 'k2', ${I_A}, 'Image', NULL),
        (${U_BIG}, ${COS_FRAME}, ${ts(OBTAINED_2)}, NULL, 'k3', ${I_BIG}, 'Image', NULL),
        (${U_BIG}, ${COS_HAT}, ${ts(OBTAINED_2)}, '{"fit": 2}', 'k4', ${M_BIG}, 'Model', NULL),
        (${U_A}, ${COS_STICKER_A}, ${ts(OBTAINED_1)}, NULL, 's1', NULL, NULL, 2),
        (${U_A}, ${COS_STICKER_A}, ${ts(OBTAINED_2)}, NULL, 's2', NULL, NULL, 5),
        (${U_A}, ${COS_STICKER_B}, ${ts(OBTAINED_2)}, NULL, 's3', NULL, NULL, NULL),
        (${U_A}, ${COS_STICKER_B}, ${ts(OBTAINED_1)}, NULL, 's4', NULL, NULL, 4)
    `);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await kysely.destroy();
  });

  // --- the instrument ---

  it('control: the comparison sees an int8 or numeric parsed differently', async () => {
    const statement = Prisma.sql`SELECT "pHash", 12.5::numeric(10, 2) AS fee FROM "Cosmetic" WHERE id = ${COS_FRAME}`;
    await exec(`UPDATE ${t('Cosmetic')} SET "pHash" = 9007199254740993 WHERE id = ${COS_FRAME}`);
    const { viaPrisma, viaKysely } = await both(statement);
    await exec(`UPDATE ${t('Cosmetic')} SET "pHash" = NULL WHERE id = ${COS_FRAME}`);
    expect(typeof viaPrisma[0].pHash).toBe('bigint');
    expect(viaPrisma[0].fee).toBeInstanceOf(Prisma.Decimal);
    expect(typeof viaKysely[0].pHash).toBe('number');
    expect(viaKysely).not.toStrictEqual(viaPrisma);
  });

  it('control: an enum array comes back as a raw literal on the pools unless cast to text[]', async () => {
    const statement = collectionPermissionsStatement({ ids: [C_PUBLIC], userId: U_B });
    const { viaPrisma, viaKysely } = await both(statement);
    expect(viaPrisma[0].contributorPermissions).toStrictEqual(['VIEW', 'ADD_REVIEW']);
    expect(viaKysely[0].contributorPermissions).toBe('{VIEW,ADD_REVIEW}');
  });

  it('control: an untyped id past int4 fails on the pg pools, where the readers leave it out', async () => {
    await expect(
      queryPrismaSql(kysely, modelPaidAccessGatesStatement([M_A, PAST_INT4]))
    ).rejects.toThrow(/out of range/);
    await expect(queryPrismaSql(kysely, stickerBalancesStatement(PAST_INT4))).rejects.toThrow(
      /out of range/
    );
    // Prisma, binding int8, answers with no row for it.
    await expect(
      prisma.$queryRaw<Row[]>(stickerBalancesStatement(PAST_INT4))
    ).resolves.toStrictEqual([]);
  });

  it("the off path's tag call sends what the reader sent before", async () => {
    const statement = stickerBalancesStatement(U_A, { newestFirst: true });
    const viaTag = await runHotRead13<Row>(prisma as never, statement, false, 'tag');
    const viaSql = await prisma.$queryRaw<Row[]>(statement);
    expect(viaTag).toHaveLength(2);
    expect(viaTag).toStrictEqual(viaSql);
  });

  // --- the user content count caches ---

  it('ledger: the counters this suite covers are every counter the factory made', () => {
    expect(userContentCountStatements.map((s) => [s.counterName, s.call, s.replicaOnly])).toEqual([
      ['modelCount', 'tag', false],
      ['modelCount:sfw', 'tag', false],
      ['modelCount:public', 'tag', false],
      ['postCount', 'tag', false],
      ['postCount:sfw', 'tag', false],
      ['postCount:public', 'tag', true],
      ['model3dCount', 'tag', false],
      ['model3dCount:sfw', 'tag', false],
      ['model3dCount:public', 'tag', false],
      ['imageVideoCount', 'sql', false],
      ['imageVideoCount:sfw', 'sql', false],
      ['imageVideoCount:public', 'sql', false],
      ['articleCount', 'tag', false],
      ['articleCount:sfw', 'tag', false],
      ['articleCount:public', 'tag', true],
      ['bountyCount', 'tag', false],
      ['bountyCount:sfw', 'tag', false],
      ['bountyCount:public', 'tag', false],
      ['bountyEntryCount', 'tag', false],
      ['collectionCount', 'tag', false],
      ['collectionCount:sfw', 'tag', false],
      ['collectionCount:public', 'tag', true],
      ['comicCount', 'tag', false],
      ['comicCount:sfw', 'tag', false],
      ['comicCount:public', 'tag', false],
      ['hasReceivedReviews', 'tag', false],
    ]);
  });

  it.each(userContentCountStatements.map((s) => [s.counterName, s] as const))(
    'content count %s: both paths agree, on a fixture that gives it rows',
    async (_, { statement }) => {
      const { viaPrisma, viaKysely } = await both(statement([U_A, U_BIG, U_NONE]));
      // Not vacuous: every counter finds U_A.
      expect(viaPrisma.some((row) => row.id === U_A)).toBe(true);
      expect(byKey('id')(viaKysely)).toStrictEqual(byKey('id')(viaPrisma));
    }
  );

  it('content counts: some rows, written out', async () => {
    const run = async (name: string) => {
      const entry = userContentCountStatements.find((s) => s.counterName === name);
      if (!entry) throw new Error(name);
      const { viaKysely } = await both(entry.statement([U_A, U_BIG, U_NONE]));
      return byKey('id')(viaKysely);
    };
    expect(await run('modelCount')).toStrictEqual([
      { id: U_A, modelCount: 1 },
      { id: U_BIG, modelCount: 1 },
    ]);
    expect(await run('modelCount:sfw')).toStrictEqual([{ id: U_A, modelCount: 1 }]);
    expect(await run('imageVideoCount')).toStrictEqual([
      { id: U_A, imageCount: 1, videoCount: 1, audioCount: 0 },
      { id: U_BIG, imageCount: 0, videoCount: 0, audioCount: 1 },
    ]);
    expect(await run('bountyEntryCount')).toStrictEqual([
      { id: U_A, bountyEntryCount: 2 },
      { id: U_BIG, bountyEntryCount: 1 },
    ]);
    expect(await run('hasReceivedReviews')).toStrictEqual([{ id: U_A, hasReceivedReviews: true }]);
  });

  // --- the entity frame and event decoration cache fills ---

  it.each([CosmeticEntity.Image, CosmeticEntity.Model])(
    'entity frames and event decorations, %s: both paths agree',
    async (entity) => {
      for (const build of [entityCosmeticStatement, entityEventDecorationStatement]) {
        const { viaPrisma, viaKysely } = await both(build(entity, [I_A, I_BIG, M_BIG, I_C]));
        expect(byKey('equippedToId')(viaKysely)).toStrictEqual(byKey('equippedToId')(viaPrisma));
      }
    }
  );

  it('entity frames and event decorations: the rows, written out', async () => {
    const frames = await both(entityCosmeticStatement(CosmeticEntity.Image, [I_A, I_BIG, I_C]));
    expect(byKey('equippedToId')(frames.viaKysely)).toStrictEqual([
      {
        cosmeticId: COS_FRAME,
        equippedToId: I_A,
        userData: { lights: { color: 'red' } },
        createdById: U_B,
      },
      { cosmeticId: COS_FRAME, equippedToId: I_BIG, userData: null, createdById: U_B },
    ]);
    const hats = await both(entityEventDecorationStatement(CosmeticEntity.Model, [M_BIG, M_A]));
    expect(hats.viaKysely).toStrictEqual([
      { cosmeticId: COS_HAT, equippedToId: M_BIG, userId: U_BIG },
    ]);
  });

  // --- getStickerBalances ---

  it.each([
    ['newest first', U_A, true],
    ['unordered', U_A, false],
    ['a user with none', U_NONE, false],
  ] as const)('getStickerBalances, %s: both paths agree', async (_, userId, newestFirst) => {
    const statement = stickerBalancesStatement(userId, { newestFirst });
    const { viaPrisma, viaKysely } = await both(statement);
    const ordered = newestFirst ? (rows: Row[]) => rows : byKey('cosmeticId');
    expect(ordered(viaKysely)).toStrictEqual(ordered(viaPrisma));
  });

  it('getStickerBalances: the rows, written out', async () => {
    const { viaKysely } = await both(stickerBalancesStatement(U_A, { newestFirst: true }));
    // Both stickers were last obtained at OBTAINED_2, so the order between them is not pinned.
    expect(byKey('cosmeticId')(viaKysely)).toStrictEqual([
      { cosmeticId: COS_STICKER_A, remaining: 7, unlimited: false },
      { cosmeticId: COS_STICKER_B, remaining: 4, unlimited: true },
    ]);
  });

  // --- getModelPaidAccessGates ---

  it('getModelPaidAccessGates: both paths agree', async () => {
    const { viaPrisma, viaKysely } = await both(
      modelPaidAccessGatesStatement([M_A, M_B, M_BIG, U_NONE])
    );
    const sorted = (rows: Row[]) =>
      byKey('modelId')(rows).map((row) => ({
        ...row,
        versionIds: [...(row.versionIds as number[])].sort(),
      }));
    expect(sorted(viaKysely)).toStrictEqual(sorted(viaPrisma));
    // M_B's only gate is on a Draft version and M_BIG's ended: only M_A is gated.
    expect(sorted(viaKysely)).toStrictEqual([
      { modelId: M_A, deadline: ENDS_AT, versionIds: [MV_A1, MV_A2] },
    ]);
  });

  // --- getUserCollectionPermissionsByIds ---

  it.each([
    ['a viewer who contributes', U_B],
    ['a viewer who does not', U_A],
    ['no viewer', undefined],
  ])('getUserCollectionPermissionsByIds, %s: both paths agree', async (_, userId) => {
    const ids = [C_PUBLIC, C_PRIVATE, C_BIG, C_NONE];
    const { viaPrisma, viaKysely } = await both(
      collectionPermissionsStatement({ ids, userId }),
      collectionPermissionsStatement({ ids, userId, kysely: true })
    );
    expect(byKey('id')(viaKysely)).toStrictEqual(byKey('id')(viaPrisma));
  });

  it('getUserCollectionPermissionsByIds: the rows, written out', async () => {
    const { viaKysely } = await both(
      collectionPermissionsStatement({
        ids: [C_PUBLIC, C_PRIVATE, C_BIG],
        userId: U_B,
        kysely: true,
      })
    );
    expect(byKey('id')(viaKysely)).toStrictEqual([
      {
        id: C_PUBLIC,
        read: 'Public',
        write: 'Review',
        userId: U_A,
        type: 'Image',
        mode: 'Contest',
        collaborationDisabledAt: null,
        archivedAt: null,
        contributorPermissions: ['VIEW', 'ADD_REVIEW'],
        hasAcceptedSeat: true,
      },
      {
        id: C_PRIVATE,
        read: 'Private',
        write: 'Private',
        userId: U_A,
        type: null,
        mode: null,
        collaborationDisabledAt: PAST,
        archivedAt: ARCHIVED_AT,
        contributorPermissions: [],
        hasAcceptedSeat: false,
      },
      {
        id: C_BIG,
        read: 'Public',
        write: 'Public',
        userId: U_BIG,
        type: 'Model',
        mode: null,
        collaborationDisabledAt: null,
        archivedAt: null,
        contributorPermissions: null,
        hasAcceptedSeat: false,
      },
    ]);
  });
});

// GitHub Actions only: the jobs there are wired with the database.
it.runIf(process.env.GITHUB_ACTIONS === 'true')('runs in CI: the parity database is wired', () => {
  expect(parityUrl).toBeTruthy();
});
