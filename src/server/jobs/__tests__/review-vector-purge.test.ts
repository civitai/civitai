import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  REVIEW_VECTOR_RETENTION_DAYS,
  purgeReviewVectors,
} from '@civitai/db-queries/review-vector-set';
import { reviewVectorPurgeJob } from '~/server/jobs/review-vector-purge';

const MIGRATION =
  'packages/civitai-db-schema/prisma/migrations/20280107120000_review_vector_set/migration.sql';
const RUN_JOBS_ROUTE = path.resolve(
  __dirname,
  '../../../pages/api/webhooks/run-jobs/[[...run]].ts'
);

const pg = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => pg.db);
  return { kyselyRead: db, kyselyWrite: db };
});

const run = () => reviewVectorPurgeJob.run({}).result;

describe('review-vector-purge job', () => {
  beforeEach(async () => {
    // The point of the job: it purges with the set's flag off. A gate on this flag fails the tests.
    delete process.env.REVIEW_VECTOR_SET_ENABLED;
    pg.db = new PGlite();
    await pg.db.exec(`CREATE TABLE "User" (id INTEGER PRIMARY KEY, "deletedAt" TIMESTAMP(3));`);
  });

  it('removes rows past 90 days and rows of deleted or missing owners, and keeps the rest', async () => {
    await pg.db.exec(readFileSync(MIGRATION, 'utf8'));
    await pg.db.exec(`
      INSERT INTO "User" (id, "deletedAt") VALUES (1, NULL), (2, now());
      INSERT INTO "ReviewVector" ("imageId", "userId", lane, "enqueuedAt", "embeddedAt", "orchBlobKey") VALUES
        (10, 1, 'open', now() - interval '90 days 12 hours', NULL, 'key-expired'),
        (11, 2, 'open', now(), NULL, 'key-owner-deleted'),
        (12, 3, 'blocked', now(), NULL, NULL),
        (13, 1, 'open', now(), NULL, NULL),
        (14, 1, 'open', now() - interval '200 days', now() - interval '10 days', 'key-kept'),
        (15, 1, 'open', now() - interval '89 days 12 hours', NULL, NULL),
        (16, 2, 'open', now() - interval '95 days', NULL, NULL);
      INSERT INTO "ReviewVectorDay" (day, counts)
      VALUES ((now() AT TIME ZONE 'UTC')::date, '{"expired": 5}');
    `);

    expect(await run()).toEqual({ expired: 2, ownerDeleted: 2 });

    const left = await pg.db.query<{ imageId: number }>(
      `SELECT "imageId" FROM "ReviewVector" ORDER BY 1`
    );
    expect(left.rows.map((r) => r.imageId)).toEqual([13, 14, 15]);
    const keys = await pg.db.query<{ key: string }>(
      `SELECT key FROM "ReviewVectorBlobDeletion" ORDER BY 1`
    );
    expect(keys.rows.map((r) => r.key)).toEqual(['key-expired', 'key-owner-deleted']);
    const day = await pg.db.query<{ counts: Record<string, number> }>(
      `SELECT counts FROM "ReviewVectorDay"`
    );
    expect(day.rows).toEqual([{ counts: { expired: 7, 'owner-deleted': 2 } }]);
  });

  it('works through more doomed rows than one batch holds', async () => {
    await pg.db.exec(readFileSync(MIGRATION, 'utf8'));
    await pg.db.exec(`
      INSERT INTO "ReviewVector" ("imageId", "userId", lane, "orchBlobKey")
      SELECT id, 9, 'open', 'key-' || id FROM generate_series(1, 5) AS id;
    `);
    const { kyselyWrite } = await import('~/server/db/kyselyDb');
    // Counts transactions, one per batch: 2 + 2 + 1 rows is three, where an unbounded batch is two.
    let transactions = 0;
    const counted = new Proxy(kyselyWrite, {
      get(target, prop) {
        if (prop === 'transaction') transactions++;
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect(await purgeReviewVectors(counted, 2)).toEqual({ expired: 0, ownerDeleted: 5 });
    expect(transactions).toBe(3);
    const keys = await pg.db.query(`SELECT key FROM "ReviewVectorBlobDeletion"`);
    expect(keys.rows).toHaveLength(5);
    const day = await pg.db.query(`SELECT counts FROM "ReviewVectorDay"`);
    expect(day.rows).toEqual([{ counts: { 'owner-deleted': 5 } }]);
  });

  it('skips while the migration is not applied', async () => {
    expect(await run()).toEqual({ skipped: 'table not applied' });
  });

  // Event-engine's process and this job would otherwise disagree on how long a row lives.
  it('keeps the retention event-engine uses', () => {
    const predicate = readFileSync(
      'apps/event-engine/src/vector-sync/review-set/predicate.ts',
      'utf8'
    );
    expect(predicate).toMatch(new RegExp(`RETENTION_DAYS = ${REVIEW_VECTOR_RETENTION_DAYS}\\b`));
  });

  // The jobs array is the schedule: without the entry the job never runs and nothing fails.
  it('is registered in the jobs array the scheduler reads', () => {
    const source = readFileSync(RUN_JOBS_ROUTE, 'utf8');
    const start = source.indexOf('export const jobs: Job[] = [');
    expect(start).toBeGreaterThan(-1);
    expect(source.slice(start, source.indexOf('];', start))).toContain('reviewVectorPurgeJob');
  });
});
