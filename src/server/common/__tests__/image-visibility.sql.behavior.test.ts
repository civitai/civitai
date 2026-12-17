import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NsfwLevel } from '~/server/common/enums';
import { OWNER_HIDDEN_REVIEWS } from '~/server/common/owner-hidden-reviews';
import {
  getImageIdsThatMayLeaveSite,
  hasBlockMarker,
  imageReviewedSql,
  isImageReviewed,
} from '~/server/common/image-visibility';
import type { ImageIngestionStatus } from '~/shared/utils/prisma/enums';

type Row = {
  ingestion: ImageIngestionStatus;
  nsfwLevelLocked: boolean;
  scanJobs: Record<string, unknown> | null;
};

/**
 * feed-go's `ImageReviewedSQL("i")`, the Go copy of `imageReviewedSql`, rendered from its source:
 * the raw-string literals of its return expression, with each `a` (the quoted alias) between them.
 */
const feedGoImageReviewedSql = (() => {
  const source = readFileSync(
    join(process.cwd(), 'apps/feed-go/internal/hydrate/users.go'),
    'utf8'
  );
  const fn = source.slice(source.indexOf('func ImageReviewedSQL('));
  const body = fn.slice(fn.indexOf('return '), fn.indexOf('\n}'));
  return [...body.matchAll(/`([^`]*)`|\ba\b/g)]
    .map(([token, literal]) => (token === 'a' ? '"i"' : literal))
    .join('');
})();

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, ingestion "ImageIngestionStatus" NOT NULL,
      "nsfwLevelLocked" boolean NOT NULL, metadata jsonb, "scanJobs" jsonb,
      "nsfwLevel" int NOT NULL DEFAULT 1, "blockedFor" text, "needsReview" text,
      "tosViolation" boolean NOT NULL DEFAULT false
    );
  `);
});
afterAll(() => db.close());
beforeEach(() => db.exec(`TRUNCATE "Image"`));

const insert = (row: Row) =>
  db.query(
    `INSERT INTO "Image" (id, ingestion, "nsfwLevelLocked", "scanJobs") VALUES (1, $1, $2, $3)`,
    [row.ingestion, row.nsfwLevelLocked, row.scanJobs ? JSON.stringify(row.scanJobs) : null]
  );

/** All three encodings' verdict on the stored row; they must agree. */
const storedReviewed = async () => {
  const sql = imageReviewedSql();
  const { rows } = await db.query<Row & { reviewed: boolean; feedGo: boolean }>(
    `SELECT ingestion, "nsfwLevelLocked", "scanJobs", ${sql.text} AS reviewed,
       ${feedGoImageReviewedSql} AS "feedGo"
     FROM "Image" i WHERE i.id = 1`,
    sql.values
  );
  const { reviewed, feedGo, ...row } = rows[0];
  const ts = isImageReviewed({ ...row, nsfwLevelReason: null });
  expect(ts, 'isImageReviewed agrees with imageReviewedSql').toBe(reviewed);
  expect(feedGo, "feed-go's ImageReviewedSQL agrees with imageReviewedSql").toBe(reviewed);
  return reviewed;
};

const reviewed = async (row: Row) => {
  await insert(row);
  return storedReviewed();
};

const locked = { nsfwLevelLocked: true };

describe('a moderator lock on an errored scan', () => {
  it('is not reviewed once a re-submit moved a permanent failure to lastFailure', async () => {
    expect(
      await reviewed({
        ingestion: 'Error',
        ...locked,
        scanJobs: {
          error: { failureClass: 'transient' },
          lastFailure: { failureClass: 'permanent' },
        },
      })
    ).toBe(false);
  });

  it('is not reviewed when the current error is permanent', async () => {
    expect(
      await reviewed({
        ingestion: 'Error',
        ...locked,
        scanJobs: { error: { failureClass: 'permanent' } },
      })
    ).toBe(false);
  });

  it('is reviewed when its frame scan stalled twice', async () => {
    expect(
      await reviewed({
        ingestion: 'Error',
        ...locked,
        scanJobs: {
          error: { failureClass: 'stalled' },
          lastFailure: { failureClass: 'stalled' },
        },
      })
    ).toBe(true);
  });

  it('is reviewed when no failure was permanent', async () => {
    expect(
      await reviewed({
        ingestion: 'Error',
        ...locked,
        scanJobs: {
          error: { failureClass: 'transient' },
          lastFailure: { failureClass: 'transient' },
        },
      })
    ).toBe(true);
  });
});

describe('a completed scan', () => {
  it('is reviewed whatever an earlier failure was', async () => {
    expect(
      await reviewed({
        ingestion: 'Scanned',
        nsfwLevelLocked: false,
        scanJobs: { lastFailure: { failureClass: 'permanent' } },
      })
    ).toBe(true);
  });
});

describe("feed-go's ImageReviewedSQL", () => {
  it.each([
    [
      'a transient error after a permanent lastFailure',
      { error: { failureClass: 'transient' }, lastFailure: { failureClass: 'permanent' } },
      'Error',
      false,
    ],
    ['a permanent error', { error: { failureClass: 'permanent' } }, 'Error', false],
    [
      'a completed scan after a permanent lastFailure',
      { lastFailure: { failureClass: 'permanent' } },
      'Scanned',
      true,
    ],
    [
      'a kept permanent failure',
      { error: { failureClass: 'transient' }, permanentFailure: true },
      'Error',
      false,
    ],
    ['a transient error', { error: { failureClass: 'transient' } }, 'Error', true],
    ['no scanJobs', null, 'Error', true],
  ] as const)('decides %s like the TS encodings', async (_label, scanJobs, ingestion, expected) => {
    expect(await reviewed({ ingestion, ...locked, scanJobs })).toBe(expected);
  });
});

type LeaveRow = {
  ingestion: ImageIngestionStatus;
  nsfwLevel: number;
  blockedFor: string | null;
  needsReview: string | null;
  tosViolation: boolean;
  nsfwLevelLocked: boolean;
};

describe('getImageIdsThatMayLeaveSite', () => {
  const clean: LeaveRow = {
    ingestion: 'Scanned',
    nsfwLevel: 1,
    blockedFor: null,
    needsReview: null,
    tosViolation: false,
    nsfwLevelLocked: false,
  };
  const client = {
    $queryRaw: (sql: { text: string; values: unknown[] }) =>
      db.query(sql.text, sql.values).then((r) => r.rows),
  } as unknown as Parameters<typeof getImageIdsThatMayLeaveSite>[0];

  const insertRows = async (rows: LeaveRow[]) => {
    for (const [index, row] of rows.entries())
      await db.query(
        `INSERT INTO "Image" (id, ingestion, "nsfwLevelLocked", "nsfwLevel", "blockedFor",
           "needsReview", "tosViolation") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          index + 1,
          row.ingestion,
          row.nsfwLevelLocked,
          row.nsfwLevel,
          row.blockedFor,
          row.needsReview,
          row.tosViolation,
        ]
      );
    return rows.map((_, index) => index + 1);
  };
  const mayLeave = async (change: Partial<LeaveRow>) => {
    await insertRows([{ ...clean, ...change }]);
    return (await getImageIdsThatMayLeaveSite(client, [1])).has(1);
  };

  it('lets a scanned, rated image with no flag leave', async () => {
    expect(await mayLeave({})).toBe(true);
  });

  it.each<[string, Partial<LeaveRow>]>([
    ['a Blocked ingestion', { ingestion: 'Blocked' }],
    ['the Blocked level', { nsfwLevel: NsfwLevel.Blocked }],
    ['a block reason', { blockedFor: 'reason' }],
    ['a review flag hidden from the uploader', { needsReview: OWNER_HIDDEN_REVIEWS[0] }],
    ['any other review flag', { needsReview: 'tag' }],
    ['an unfinished scan', { ingestion: 'Pending' }],
    ['an errored scan, even with a locked rating', { ingestion: 'Error', nsfwLevelLocked: true }],
    ['an unrated level', { nsfwLevel: 0 }],
    ['a ToS violation', { tosViolation: true }],
  ])('keeps back an image with %s', async (_, change) => {
    expect(await mayLeave(change)).toBe(false);
  });

  it('never lets an image with a block marker leave (parity with hasBlockMarker)', async () => {
    const rows: LeaveRow[] = [];
    for (const ingestion of ['Scanned', 'Blocked', 'Rescan', 'Error'] as const)
      for (const nsfwLevel of [1, 0, NsfwLevel.Blocked])
        for (const blockedFor of [null, 'reason'])
          rows.push({ ...clean, ingestion, nsfwLevel, blockedFor });
    const ids = await insertRows(rows);

    const allowed = await getImageIdsThatMayLeaveSite(client, ids);

    const expected = rows.flatMap((row, index) =>
      !hasBlockMarker(row) && row.ingestion === 'Scanned' && row.nsfwLevel !== 0 ? [index + 1] : []
    );
    expect([...allowed].sort((a, b) => a - b)).toEqual(expected);
    expect(expected.length).toBeGreaterThan(0);
  });
});
