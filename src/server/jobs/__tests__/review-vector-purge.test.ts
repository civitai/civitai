import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { REVIEW_VECTOR_RETENTION_DAYS } from '@civitai/db-queries/review-vector-set';
import { reviewVectorPurgeJob } from '~/server/jobs/review-vector-purge';

const MIGRATION =
  'packages/civitai-db-schema/prisma/migrations/20280107120000_review_vector_set/migration.sql';

const pg = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => pg.db);
  return { kyselyRead: db, kyselyWrite: db };
});

const run = () => reviewVectorPurgeJob.run({}).result;

describe('review-vector-purge job', () => {
  beforeEach(async () => {
    delete process.env.REVIEW_VECTOR_SET_ENABLED;
    pg.db = new PGlite();
    await pg.db.exec(`CREATE TABLE "User" (id INTEGER PRIMARY KEY, "deletedAt" TIMESTAMP(3));`);
  });

  it('with the set flag off, removes rows past retention and rows of deleted or missing owners', async () => {
    await pg.db.exec(readFileSync(MIGRATION, 'utf8'));
    await pg.db.exec(`
      INSERT INTO "User" (id, "deletedAt") VALUES (1, NULL), (2, now());
      INSERT INTO "ReviewVector" ("imageId", "userId", lane, "enqueuedAt", "embeddedAt", "orchBlobKey") VALUES
        (10, 1, 'open', now() - interval '91 days', NULL, 'key-expired'),
        (11, 2, 'open', now(), NULL, 'key-owner-deleted'),
        (12, 3, 'blocked', now(), NULL, NULL),
        (13, 1, 'open', now(), NULL, NULL),
        (14, 1, 'open', now() - interval '200 days', now() - interval '10 days', 'key-kept');
    `);

    expect(await run()).toEqual({ expired: 1, ownerDeleted: 2 });

    const left = await pg.db.query<{ imageId: number }>(
      `SELECT "imageId" FROM "ReviewVector" ORDER BY 1`
    );
    expect(left.rows.map((r) => r.imageId)).toEqual([13, 14]);
    const keys = await pg.db.query<{ key: string }>(
      `SELECT key FROM "ReviewVectorBlobDeletion" ORDER BY 1`
    );
    expect(keys.rows.map((r) => r.key)).toEqual(['key-expired', 'key-owner-deleted']);
    const day = await pg.db.query<{ counts: Record<string, number> }>(
      `SELECT counts FROM "ReviewVectorDay"`
    );
    expect(day.rows).toEqual([{ counts: { expired: 1, 'owner-deleted': 2 } }]);
  });

  it('keeps a row one day inside retention', async () => {
    await pg.db.exec(readFileSync(MIGRATION, 'utf8'));
    await pg.db.exec(`
      INSERT INTO "User" (id) VALUES (1);
      INSERT INTO "ReviewVector" ("imageId", "userId", lane, "enqueuedAt")
      VALUES (20, 1, 'open', now() - interval '${REVIEW_VECTOR_RETENTION_DAYS - 1} days');
    `);
    expect(await run()).toEqual({ expired: 0, ownerDeleted: 0 });
  });

  it('skips while the migration is not applied', async () => {
    expect(await run()).toEqual({ skipped: 'table not applied' });
  });

  it('keeps the retention event-engine uses', () => {
    const predicate = readFileSync(
      'apps/event-engine/src/vector-sync/review-set/predicate.ts',
      'utf8'
    );
    expect(predicate).toContain(`RETENTION_DAYS = ${REVIEW_VECTOR_RETENTION_DAYS};`);
  });
});
