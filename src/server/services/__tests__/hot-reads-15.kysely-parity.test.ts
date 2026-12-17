import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prisma, PrismaClient } from '@prisma/client';
import { createKyselyClients } from '@civitai/db/kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadParitySchema } from '~/server/db/__tests__/parity-schema';
import { queryPrismaSql } from '~/server/db/prisma-sql-kysely';
import { runHotRead13 } from '~/server/services/hot-reads-13.reads';
import {
  pagedResourceReviewsStatements,
  recommendedByStatement,
  reviewImageCountsStatement,
} from '~/server/services/resourceReview.service';

/**
 * Parity gate for `kysely-hot-reads-15`: each statement the switch moves is run through BOTH
 * executors against the same rows, and the Kysely rows must equal Prisma's `toStrictEqual`, which
 * compares every value's JS type too (a `bigint` or `Prisma.Decimal` against a `number` fails).
 * Rows are compared in the order each executor returned them: the order is part of the answer.
 *
 * The fixture (fixtures/hot-reads-15-parity-schema.sql) holds every relation these statements read
 * with every column typed as schema.full.prisma declares it. Rows use pairwise-distinct ids, ids
 * near the top of int4, NULLs, JSON, and a `createdAt` tie.
 *
 * Runs in CI: the `unit` job points KYSELY_HOT_READS_15_PARITY_DATABASE_URL at its throwaway
 * Postgres, and a test below fails if that wiring is lost. Locally, KYSELY_PARITY_DATABASE_URL
 * works too, and must point at a THROWAWAY database: the suite drops and recreates the
 * `hot_reads_15_parity` schema.
 */
const parityUrl =
  process.env.KYSELY_HOT_READS_15_PARITY_DATABASE_URL ?? process.env.KYSELY_PARITY_DATABASE_URL;
const SCHEMA = 'hot_reads_15_parity';

const here = dirname(fileURLToPath(import.meta.url));
const schemaStatements = loadParitySchema(resolve(here, 'fixtures/hot-reads-15-parity-schema.sql'));

const withSchema = (url: string) => {
  const parsed = new URL(url);
  parsed.searchParams.set('schema', SCHEMA);
  parsed.searchParams.set('connection_limit', '1');
  return parsed.toString();
};

// Pairwise distinct, none equal to a count, a rating, a limit, an offset or a level. R_BIG sits near
// the top of int4.
const MODEL = 15201;
const MODEL_EMPTY = 15299; // no reviews
const V = 15301;
const V_OTHER = 15302;
const VIEWER = 15101;
const R_A = 15102;
const R_B = 15103;
const R_C = 15104;
const R_DELETED = 15105;
const R_EXCLUDED = 15109;
const R_BIG = 2147483101;
const RV_1 = 15401;
const RV_2 = 15402;
const RV_3 = 15403;
const RV_4 = 15404;
const RV_5 = 15405;
const RV_6 = 15406;
const RV_7 = 15407;
const P_LIVE = 15601;
const P_PENDING = 15602;
const P_B = 15603;
const I_1 = 15701;
const I_2 = 15702;
const I_3 = 15703;
const PAST_INT4 = 3_000_000_000;
// Browsing levels: 1 is PG, 4 is R.
const ALL_LEVELS = 31;
const PG_ONLY = 1;

const T_1 = new Date('2026-05-01T10:00:00.001Z');
const T_TIE = new Date('2026-04-01T10:00:00.002Z'); // RV_2 and RV_6
const T_3 = new Date('2026-03-01T10:00:00.003Z');
const T_4 = new Date('2026-02-01T10:00:00.004Z');
const T_5 = new Date('2026-01-15T10:00:00.005Z');
const T_7 = new Date('2026-01-01T10:00:00.007Z');
const PUBLISHED = new Date('2025-12-01T00:00:00.000Z');

const ts = (date: Date | null) =>
  date ? `'${date.toISOString().replace('T', ' ').replace('Z', '')}'` : 'NULL';

/**
 * What each reader's `$queryRaw` tag call sent before its statement moved to a builder, recorded
 * from the pre-change readers (`$queryRaw` stubbed, the call's pieces rebuilt with `Prisma.sql`)
 * with these inputs. Not derived from the builders under test. The three long statements (the
 * image-count CASE and the hasImages page) are pinned by the sha256 of `JSON.stringify({ text,
 * values })`.
 */
const PRE_CHANGE = {
  // getPagedResourceReviews({ modelId: MODEL, limit: 2, page: 2, browsingLevel: 31 }), no viewer.
  pagedCount: {
    text: '\n        SELECT COUNT(rr.id)::int as count\n        FROM "ResourceReview" rr\n        WHERE rr."modelId" = $1 AND (rr."postId" IS NULL OR EXISTS (SELECT 1 FROM "Post" rvp WHERE rvp.id = rr."postId" AND rvp."publishedAt" <= now()))\n      ',
    values: [MODEL],
  },
  pagedRows: {
    text: '\n    \n    SELECT\n      rr.id,\n      rr."modelVersionId",\n      rr."modelId",\n      rr.rating,\n      rr.recommended,\n      rr.details,\n      rr."createdAt",\n      rr.nsfw,\n      rr.exclude,\n      rr.metadata,\n      rr."userId",\n      rr."postId",\n      (SELECT COUNT(*)::int FROM "CommentV3" v\n        WHERE v."entityType" = $1::"CommentEntityType" AND v."parentId" IS NULL AND v."deletedAt" IS NULL AND NOT v."tosViolation" AND v."entityId" = rr.id) as "commentCount"\n    FROM "ResourceReview" rr\n    WHERE rr."modelId" = $2 AND (rr."postId" IS NULL OR EXISTS (SELECT 1 FROM "Post" rvp WHERE rvp.id = rr."postId" AND rvp."publishedAt" <= now()))\n    ORDER BY rr."createdAt" DESC\n    LIMIT $3\n    OFFSET $4\n  ',
    values: ['review', MODEL, 2, 2],
  },
  // The same call's image counts, for a page holding RV_1 and RV_2.
  imageCountsAllLevels: 'fd781d10f85c624455a5981ef83f44dc7860ad2393abc6dad925615f9b978251',
  // getPagedResourceReviews({ modelId: MODEL, modelVersionId: V, limit: 2, page: 1,
  // browsingLevel: 1, writtenOnly, hasImages, recommended: false, username: R_C's }), viewer
  // VIEWER, who hides R_EXCLUDED: the page (no COUNT on this path), then its image counts.
  filteredRows: '108040e77f419be63d01a2cd96584369abdd6b166951aec5723303507a3ffbe6',
  imageCountsPgOnly: '6218280999f6b93cdcb1f0a9b2658611596054be21e2e42265ce209c4c08338f',
  // getRecommendedBy({ modelId: MODEL, modelVersionId: V, limit: 2, cursor: 2 }), viewer VIEWER,
  // who hides R_EXCLUDED.
  recommendedBy: {
    text: '\n    SELECT rr."userId", rr."createdAt"\n    FROM "ResourceReview" rr\n    WHERE rr."modelVersionId" = $1 AND ((rr."postId" IS NULL OR EXISTS (SELECT 1 FROM "Post" rvp WHERE rvp.id = rr."postId" AND rvp."publishedAt" <= now())) OR rr."userId" = $2) AND (\n  NOT rr.exclude AND NOT rr."tosViolation" AND NOT rr.nsfw\n  AND rr.recommended = TRUE\n  AND (\n    rr.details IS NULL OR rr.details = \'\'\n    OR btrim(regexp_replace(rr.details, \'<[^>]*>|&nbsp;\', \'\', \'g\')) = \'\'\n  )\n) AND EXISTS (SELECT 1 FROM "User" u WHERE u.id = rr."userId" AND u."deletedAt" IS NULL) AND rr."userId" != ALL($3::int[])\n    ORDER BY rr."createdAt" DESC, rr.id DESC\n    LIMIT $4\n    OFFSET $5\n  ',
    values: [V, VIEWER, [R_EXCLUDED], 3, 2],
  },
};

const digest = ({ text, values }: { text: string; values: unknown[] }) =>
  createHash('sha256').update(JSON.stringify({ text, values })).digest('hex');

type Row = Record<string, unknown>;
type PagedInput = Parameters<typeof pagedResourceReviewsStatements>[0]['input'];
const paged = (
  input: Partial<PagedInput>,
  {
    userId,
    reviewerId,
    excludedUserIds = [],
  }: Partial<{
    userId: number;
    reviewerId: number;
    excludedUserIds: number[];
  }> = {}
) =>
  pagedResourceReviewsStatements({
    input: { modelId: MODEL, limit: 3, page: 1, browsingLevel: ALL_LEVELS, ...input },
    userId,
    reviewerId,
    excludedUserIds,
  });

describe.skipIf(!parityUrl)('hot reads 15: Kysely returns exactly what Prisma returned', () => {
  const prisma = new PrismaClient({ datasourceUrl: parityUrl && withSchema(parityUrl) });
  // As the app's pools parse (`@civitai/db/kysely` registers the int8, numeric and timestamp
  // parsers), with the fixture's schema on the search path.
  const { db: kysely } = createKyselyClients<Record<string, never>>({
    connectionString: parityUrl,
    singleClient: true,
    options: `-c search_path=${SCHEMA}`,
  });
  const t = (table: string) => `"${SCHEMA}"."${table}"`;
  const exec = (statement: string) => prisma.$executeRawUnsafe(statement);

  /** The off path's rows (Prisma) and the on path's (Kysely) for one statement. */
  const both = async (statement: Prisma.Sql) => ({
    viaPrisma: await prisma.$queryRaw<Row[]>(statement),
    viaKysely: await queryPrismaSql<Row>(kysely, statement),
  });
  /** Both executors' rows, asserted equal; Kysely's, for a written-out check. */
  const agreed = async (statement: Prisma.Sql) => {
    const { viaPrisma, viaKysely } = await both(statement);
    expect(viaKysely).toStrictEqual(viaPrisma);
    return viaKysely;
  };
  const ids = (rows: Row[]) => rows.map((row) => row.id);

  beforeAll(async () => {
    for (const statement of schemaStatements) await exec(statement);

    await exec(`
      INSERT INTO ${t('User')} (id, username, "deletedAt") VALUES
        (${VIEWER}, 'viewer', NULL), (${R_A}, 'a', NULL), (${R_B}, 'b', NULL), (${R_C}, 'c', NULL),
        (${R_DELETED}, 'gone', ${ts(PUBLISHED)}), (${R_EXCLUDED}, 'hidden', NULL),
        (${R_BIG}, 'big', NULL)
    `);
    await exec(`
      INSERT INTO ${t('Post')} (id, "userId", "publishedAt", availability, metadata) VALUES
        (${P_LIVE}, ${R_A}, ${ts(PUBLISHED)}, 'Public', '{}'),
        (${P_PENDING}, ${VIEWER}, NULL, 'Public', NULL),
        (${P_B}, ${R_B}, ${ts(PUBLISHED)}, 'Public', NULL)
    `);
    // I_1 (PG) and I_2 (R) in RV_1's post, I_3 (PG) in R_B's: all used V and all servable.
    await exec(`
      INSERT INTO ${t('Image')}
        (id, "userId", "postId", "nsfwLevel", ingestion, "needsReview", "blockedFor",
         "acceptableMinor", "nsfwLevelLocked", "index", metadata, "scanJobs")
      VALUES
        (${I_1}, ${R_A}, ${P_LIVE}, 1, 'Scanned', NULL, NULL, FALSE, FALSE, 0, NULL, NULL),
        (${I_2}, ${R_A}, ${P_LIVE}, 4, 'Scanned', NULL, NULL, FALSE, FALSE, 1, '{}', NULL),
        (${I_3}, ${R_B}, ${P_B}, 1, 'Scanned', NULL, NULL, FALSE, FALSE, NULL, NULL, '{}')
    `);
    await exec(`
      INSERT INTO ${t('ImageResourceNew')} ("imageId", "modelVersionId", detected) VALUES
        (${I_1}, ${V}, FALSE), (${I_2}, ${V}, TRUE), (${I_3}, ${V}, FALSE)
    `);
    // Newest first: RV_1, then RV_2 and RV_6 tied, RV_3, RV_4, RV_5 (a pending post: only its
    // author sees it), RV_7 (a deleted reviewer).
    const review = (
      id: number,
      version: number,
      userId: number,
      postId: number | null,
      rating: number,
      recommended: boolean,
      details: string | null,
      createdAt: Date,
      metadata: string | null
    ) =>
      `(${id}, ${MODEL}, ${version}, ${userId}, ${postId ?? 'NULL'}, ${rating}, ${recommended}, ${
        details === null ? 'NULL' : `'${details}'`
      }, ${ts(createdAt)}, FALSE, FALSE, FALSE, ${metadata === null ? 'NULL' : `'${metadata}'`})`;
    await exec(`
      INSERT INTO ${t('ResourceReview')}
        (id, "modelId", "modelVersionId", "userId", "postId", rating, recommended, details,
         "createdAt", nsfw, exclude, "tosViolation", metadata)
      VALUES
        ${[
          review(RV_1, V, R_A, P_LIVE, 5, true, '<p>great</p>', T_1, '{"a": {"b": [1, "x"]}}'),
          review(RV_2, V, R_B, null, 4, true, null, T_TIE, null),
          review(RV_3, V_OTHER, R_C, null, 1, false, 'text body', T_3, null),
          review(RV_4, V, R_EXCLUDED, null, 2, true, null, T_4, '{"flag": true}'),
          review(RV_5, V, VIEWER, P_PENDING, 3, true, null, T_5, null),
          review(RV_6, V, R_BIG, null, 4, true, '<p>&nbsp;</p>', T_TIE, '[]'),
          review(RV_7, V, R_DELETED, null, 5, true, 'plain words', T_7, null),
        ].join(',\n')}
    `);
    // RV_1: one counted comment (a deleted one and a reply are not); RV_2: a ToS-hidden one;
    // an image comment that shares RV_3's id.
    await exec(`
      INSERT INTO ${t('CommentV3')}
        (id, "entityType", "entityId", "parentId", "deletedAt", "tosViolation")
      VALUES
        (15801, 'review', ${RV_1}, NULL, NULL, FALSE),
        (15802, 'review', ${RV_1}, NULL, ${ts(PUBLISHED)}, FALSE),
        (15803, 'review', ${RV_1}, 15801, NULL, FALSE),
        (15804, 'review', ${RV_2}, NULL, NULL, TRUE),
        (15805, 'image', ${RV_3}, NULL, NULL, FALSE)
    `);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await kysely.destroy();
  });

  describe('controls, and what the off path sends', () => {
    it('control: the comparison sees an int8 or numeric parsed differently', async () => {
      const { viaPrisma, viaKysely } = await both(
        Prisma.sql`SELECT COUNT(rr.id) AS count, 12.5::numeric(10, 2) AS fee FROM "ResourceReview" rr`
      );
      expect(typeof viaPrisma[0].count).toBe('bigint');
      expect(viaPrisma[0].fee).toBeInstanceOf(Prisma.Decimal);
      expect(typeof viaKysely[0].count).toBe('number');
      expect(viaKysely).not.toStrictEqual(viaPrisma);
    });

    it('control: the comparison sees a row order difference', async () => {
      const { viaKysely } = await both(paged({ limit: 10 }).rows);
      expect(viaKysely.length).toBeGreaterThan(1);
      expect([...viaKysely].reverse()).not.toStrictEqual(viaKysely);
    });

    it('control: an untyped id past int4, or one that is not an integer, fails on the pg pools, where the readers stay on Prisma', async () => {
      const big = recommendedByStatement({
        modelVersionId: PAST_INT4,
        limit: 2,
        page: 1,
        excludedUserIds: [],
      });
      await expect(queryPrismaSql(kysely, big)).rejects.toThrow(/out of range/);
      // Prisma, binding int8, answers with no row for it.
      await expect(prisma.$queryRaw<Row[]>(big)).resolves.toStrictEqual([]);

      const fractional = paged({ modelVersionId: 1.5 }).rows;
      await expect(queryPrismaSql(kysely, fractional)).rejects.toThrow(/invalid input syntax/);
      await expect(prisma.$queryRaw<Row[]>(fractional)).resolves.toStrictEqual([]);
    });

    const sentBy = async (statement: Prisma.Sql) => {
      const sent: unknown[][] = [];
      const client = {
        $queryRaw: (...args: unknown[]) => {
          sent.push(args);
          return Promise.resolve([]);
        },
      };
      await runHotRead13(client as never, statement, false, 'tag');
      expect(sent).toHaveLength(1);
      const [strings, ...values] = sent[0] as [TemplateStringsArray, ...unknown[]];
      // A tag call, as before.
      expect(Array.isArray(strings.raw)).toBe(true);
      // Prisma builds a tag call's statement with `Prisma.sql(strings, ...values)`.
      const rebuilt = Prisma.sql(strings, ...values);
      return { text: rebuilt.text, values: rebuilt.values };
    };

    it("the off path's tag calls send exactly what the readers sent before", async () => {
      const unfiltered = paged({ limit: 2, page: 2, browsingLevel: ALL_LEVELS });
      if (!unfiltered.count) throw new Error('the unfiltered list counts');
      expect(await sentBy(unfiltered.count)).toStrictEqual(PRE_CHANGE.pagedCount);
      expect(await sentBy(unfiltered.rows)).toStrictEqual(PRE_CHANGE.pagedRows);
      expect(digest(await sentBy(reviewImageCountsStatement([RV_1, RV_2], ALL_LEVELS)))).toBe(
        PRE_CHANGE.imageCountsAllLevels
      );

      const filtered = paged(
        {
          modelVersionId: V,
          limit: 2,
          page: 1,
          browsingLevel: PG_ONLY,
          writtenOnly: true,
          hasImages: true,
          recommended: false,
        },
        { userId: VIEWER, reviewerId: R_C, excludedUserIds: [R_EXCLUDED] }
      );
      expect(filtered.count).toBeUndefined();
      expect(digest(await sentBy(filtered.rows))).toBe(PRE_CHANGE.filteredRows);
      expect(digest(await sentBy(reviewImageCountsStatement([RV_1, RV_2], PG_ONLY)))).toBe(
        PRE_CHANGE.imageCountsPgOnly
      );

      expect(
        await sentBy(
          recommendedByStatement({
            modelVersionId: V,
            userId: VIEWER,
            limit: 2,
            page: 2,
            excludedUserIds: [R_EXCLUDED],
          })
        )
      ).toStrictEqual(PRE_CHANGE.recommendedBy);
    });

    it("the off path's rows are what the pre-change statement returns", async () => {
      const viaOffPath = await runHotRead13<Row>(
        prisma as never,
        paged({ limit: 2, page: 2 }).rows,
        false,
        'tag'
      );
      const viaPreChange = await prisma.$queryRawUnsafe<Row[]>(
        PRE_CHANGE.pagedRows.text,
        ...PRE_CHANGE.pagedRows.values
      );
      expect(viaOffPath).toHaveLength(2);
      expect(viaOffPath).toStrictEqual(viaPreChange);
    });
  });

  describe('getPagedResourceReviews', () => {
    it('the count and pages of the whole model: both paths agree, page by page', async () => {
      const page = (n: number) => paged({ limit: 3, page: n });
      const first = page(1);
      if (!first.count) throw new Error('the unfiltered list counts');
      // RV_5 is in a pending post, so a signed-out viewer does not see it.
      expect(await agreed(first.count)).toStrictEqual([{ count: 6 }]);
      const page1 = await agreed(first.rows);
      // RV_2 and RV_6 tie on createdAt; the statement leaves their order to the plan, and both
      // executors run the same plan.
      expect(ids(page1)[0]).toBe(RV_1);
      expect(ids(page1).slice(1).sort()).toStrictEqual([RV_2, RV_6]);
      expect(ids(await agreed(page(2).rows))).toStrictEqual([RV_3, RV_4, RV_7]);
      // Past the end: no rows.
      expect(await agreed(page(3).rows)).toStrictEqual([]);
      // page 0 is the first page.
      expect(ids(await agreed(page(0).rows))).toStrictEqual(ids(page1));
    });

    it('the rows, written out', async () => {
      const rows = await agreed(paged({ limit: 3, page: 2 }).rows);
      expect(rows).toStrictEqual([
        {
          id: RV_3,
          modelVersionId: V_OTHER,
          modelId: MODEL,
          rating: 1,
          recommended: false,
          details: 'text body',
          createdAt: T_3,
          nsfw: false,
          exclude: false,
          metadata: null,
          userId: R_C,
          postId: null,
          commentCount: 0,
        },
        {
          id: RV_4,
          modelVersionId: V,
          modelId: MODEL,
          rating: 2,
          recommended: true,
          details: null,
          createdAt: T_4,
          nsfw: false,
          exclude: false,
          metadata: { flag: true },
          userId: R_EXCLUDED,
          postId: null,
          commentCount: 0,
        },
        {
          id: RV_7,
          modelVersionId: V,
          modelId: MODEL,
          rating: 5,
          recommended: true,
          details: 'plain words',
          createdAt: T_7,
          nsfw: false,
          exclude: false,
          metadata: null,
          userId: R_DELETED,
          postId: null,
          commentCount: 0,
        },
      ]);
      const [first] = await agreed(paged({ limit: 1 }).rows);
      expect(first).toStrictEqual({
        id: RV_1,
        modelVersionId: V,
        modelId: MODEL,
        rating: 5,
        recommended: true,
        details: '<p>great</p>',
        createdAt: T_1,
        nsfw: false,
        exclude: false,
        metadata: { a: { b: [1, 'x'] } },
        userId: R_A,
        postId: P_LIVE,
        commentCount: 1,
      });
    });

    it('one version, for its pending author, with a hidden reviewer: both paths agree', async () => {
      const statements = paged(
        { modelVersionId: V, limit: 10 },
        { userId: VIEWER, excludedUserIds: [R_EXCLUDED] }
      );
      if (!statements.count) throw new Error('the unfiltered list counts');
      expect(await agreed(statements.count)).toStrictEqual([{ count: 5 }]);
      const rows = await agreed(statements.rows);
      expect(ids(rows)[0]).toBe(RV_1);
      expect(ids(rows).slice(1, 3).sort()).toStrictEqual([RV_2, RV_6]);
      expect(ids(rows).slice(3)).toStrictEqual([RV_5, RV_7]);
    });

    it.each<[string, Partial<PagedInput>, { reviewerId?: number }, number[]]>([
      ['not recommended', { recommended: false }, {}, [RV_3]],
      ['by one reviewer', {}, { reviewerId: R_C }, [RV_3]],
      ['an empty model', { modelId: MODEL_EMPTY }, {}, []],
    ])('%s: both paths agree, count included', async (_, input, opts, expected) => {
      const statements = paged(input, opts);
      if (!statements.count) throw new Error('the unfiltered list counts');
      expect(await agreed(statements.count)).toStrictEqual([{ count: expected.length }]);
      expect(ids(await agreed(statements.rows))).toStrictEqual(expected);
    });

    it('written only pages by hasMore: one extra row, and none at the end', async () => {
      const first = paged({ modelVersionId: V, writtenOnly: true, limit: 1 });
      expect(first.count).toBeUndefined();
      // RV_1 and RV_7 are written (RV_6's text is only markup), so a page of 1 reads 2.
      expect(ids(await agreed(first.rows))).toStrictEqual([RV_1, RV_7]);
      const second = paged({ modelVersionId: V, writtenOnly: true, limit: 1, page: 2 });
      expect(ids(await agreed(second.rows))).toStrictEqual([RV_7]);
    });

    it.each([
      ['every level', ALL_LEVELS, [RV_1, RV_2]],
      ['PG only', PG_ONLY, [RV_1, RV_2]],
    ] as const)(
      'with images, %s: both paths agree (a post image, and a reviewer image)',
      async (_, browsingLevel, expected) => {
        const statements = paged({ modelVersionId: V, hasImages: true, browsingLevel, limit: 5 });
        expect(ids(await agreed(statements.rows))).toStrictEqual(expected);
      }
    );

    it('the pre-change filter set (written, with images, not recommended, one reviewer): both paths agree', async () => {
      const rows = await agreed(
        paged(
          {
            modelVersionId: V,
            browsingLevel: PG_ONLY,
            writtenOnly: true,
            hasImages: true,
            recommended: false,
          },
          { userId: VIEWER, reviewerId: R_A, excludedUserIds: [R_EXCLUDED] }
        ).rows
      );
      // RV_1 is R_A's and written, with images, but recommended.
      expect(rows).toStrictEqual([]);
      const recommended = await agreed(
        paged(
          { modelVersionId: V, browsingLevel: PG_ONLY, writtenOnly: true, hasImages: true },
          { userId: VIEWER, reviewerId: R_A, excludedUserIds: [R_EXCLUDED] }
        ).rows
      );
      expect(ids(recommended)).toStrictEqual([RV_1]);
    });
  });

  describe('getReviewImageCounts', () => {
    it.each([
      ['every level', ALL_LEVELS, { [RV_1]: 2, [RV_2]: 1, [RV_3]: 0, [RV_6]: 0 }],
      ['PG only', PG_ONLY, { [RV_1]: 1, [RV_2]: 1, [RV_3]: 0, [RV_6]: 0 }],
    ] as const)('%s: both paths agree, and the counts', async (_, level, expected) => {
      const rows = await agreed(reviewImageCountsStatement([RV_1, RV_2, RV_3, RV_6], level));
      expect(Object.fromEntries(rows.map((row) => [row.id, row.imageCount]))).toStrictEqual(
        expected
      );
    });
  });

  describe('getRecommendedBy', () => {
    const page = (n: number, limit = 1, userId?: number, excludedUserIds: number[] = []) =>
      recommendedByStatement({ modelVersionId: V, userId, limit, page: n, excludedUserIds });

    it('pages through the thumbs-only reviewers in order, the createdAt tie broken by id', async () => {
      // Thumbs-only on V: RV_2 and RV_6 (tied, RV_6's id is higher), RV_4. RV_7 has text and a
      // deleted reviewer, RV_5 is pending, RV_1 has text.
      expect(await agreed(page(1, 2))).toStrictEqual([
        { userId: R_BIG, createdAt: T_TIE },
        { userId: R_B, createdAt: T_TIE },
        { userId: R_EXCLUDED, createdAt: T_4 },
      ]);
      expect(await agreed(page(2, 2))).toStrictEqual([{ userId: R_EXCLUDED, createdAt: T_4 }]);
      expect(await agreed(page(3, 2))).toStrictEqual([]);
    });

    it('a viewer sees their own pending thumb, and not a hidden reviewer', async () => {
      expect(await agreed(page(1, 10, VIEWER, [R_EXCLUDED]))).toStrictEqual([
        { userId: R_BIG, createdAt: T_TIE },
        { userId: R_B, createdAt: T_TIE },
        { userId: VIEWER, createdAt: T_5 },
      ]);
    });
  });
});

// GitHub Actions only: the jobs there are wired with the database.
it.runIf(process.env.GITHUB_ACTIONS === 'true')('runs in CI: the parity database is wired', () => {
  expect(parityUrl).toBeTruthy();
});
