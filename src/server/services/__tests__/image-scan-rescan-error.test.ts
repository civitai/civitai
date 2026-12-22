import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { NsfwLevel } from '~/server/common/enums';
import { ingestionAfterScanErrorSql } from '~/server/common/image-visibility';
import { IMAGE_RESCAN_RETRY_LIMIT } from '~/server/services/image-scan-failure';

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending','Scanned','Error','Blocked','NotFound','PendingManualAssignment','Rescan');
    CREATE TABLE "Image" (id int PRIMARY KEY, ingestion "ImageIngestionStatus" NOT NULL,
      "nsfwLevel" int NOT NULL DEFAULT 1, metadata jsonb, "blockedFor" text, "scanJobs" jsonb,
      "scannedAt" timestamp(3));
  `);
});

type Row = {
  ingestion: string;
  nsfwLevel?: number;
  metadata?: object;
  blockedFor?: string;
  scanJobs?: object;
  scannedAt?: string | null;
};

// Runs the real fragment the scan error UPDATE uses against one row; permanent unless `transient`.
async function afterError(row: Row, { transient = false } = {}) {
  await db.query(`DELETE FROM "Image"`);
  await db.query(`INSERT INTO "Image" VALUES (1, $1, $2, $3, $4, $5, $6)`, [
    row.ingestion,
    row.nsfwLevel ?? NsfwLevel.PG,
    row.metadata ? JSON.stringify(row.metadata) : null,
    row.blockedFor ?? null,
    row.scanJobs ? JSON.stringify(row.scanJobs) : null,
    row.scannedAt === undefined ? '2026-01-01' : row.scannedAt,
  ]);
  const sql = Prisma.sql`UPDATE "Image" SET ingestion = ${ingestionAfterScanErrorSql({
    permanent: !transient,
  })} WHERE id = 1 RETURNING ingestion::text AS ingestion`;
  const r = await db.query(sql.text, sql.values as unknown[]);
  return (r.rows[0] as { ingestion: string }).ingestion;
}

const rescanOfScanned = { retryCount: 0, rescanOfScanned: true };

describe('a failed rescan of an image that was already Scanned', () => {
  it('goes back to Scanned rather than Error', async () => {
    expect(await afterError({ ingestion: 'Rescan', scanJobs: rescanOfScanned })).toBe('Scanned');
  });

  it('stays in Rescan on a transient failure until its retries are spent', async () => {
    expect(
      await afterError({ ingestion: 'Rescan', scanJobs: rescanOfScanned }, { transient: true })
    ).toBe('Rescan');
    const lastTry = { ...rescanOfScanned, retryCount: IMAGE_RESCAN_RETRY_LIMIT - 1 };
    expect(await afterError({ ingestion: 'Rescan', scanJobs: lastTry }, { transient: true })).toBe(
      'Scanned'
    );
  });

  it('still errors a rescan of an image that was never Scanned', async () => {
    expect(await afterError({ ingestion: 'Rescan', scanJobs: { retryCount: 0 } })).toBe('Error');
    expect(await afterError({ ingestion: 'Pending' })).toBe('Error');
  });

  // Scanned without a rating (a never-scanned or unrated row) is no earlier verdict to go back to.
  it('still errors a rescan of a row that was Scanned without a rating', async () => {
    expect(
      await afterError({ ingestion: 'Rescan', scanJobs: rescanOfScanned, scannedAt: null })
    ).toBe('Error');
    expect(await afterError({ ingestion: 'Rescan', scanJobs: rescanOfScanned, nsfwLevel: 0 })).toBe(
      'Error'
    );
  });

  it('holds a rescan blocked since it began for its next try, and errors one at the Blocked level', async () => {
    expect(
      await afterError({ ingestion: 'Rescan', scanJobs: rescanOfScanned, blockedFor: 'moderated' })
    ).toBe('Rescan');
    expect(
      await afterError({
        ingestion: 'Rescan',
        scanJobs: rescanOfScanned,
        nsfwLevel: NsfwLevel.Blocked,
      })
    ).toBe('Error');
  });

  // A judge's rating above the current level waits on the rescan; restoring would show it below it.
  it('still errors when a judge rated it above its current level', async () => {
    expect(
      await afterError({
        ingestion: 'Rescan',
        scanJobs: rescanOfScanned,
        nsfwLevel: NsfwLevel.PG,
        metadata: { judgeRating: { nsfwLevel: NsfwLevel.X } },
      })
    ).toBe('Error');
    expect(
      await afterError({
        ingestion: 'Rescan',
        scanJobs: rescanOfScanned,
        nsfwLevel: NsfwLevel.R,
        metadata: { judgeRating: { nsfwLevel: NsfwLevel.R } },
      })
    ).toBe('Scanned');
  });

  // The scan-error write runs this on every row: a malformed rating must not make it throw.
  it('reads a malformed judge rating as no rating', async () => {
    expect(
      await afterError({
        ingestion: 'Rescan',
        scanJobs: rescanOfScanned,
        metadata: { judgeRating: { nsfwLevel: 'high' } },
      })
    ).toBe('Scanned');
  });
});
