import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { priorScanFailureClassSql } from '~/server/services/image-scan-failure';

// The `ingest-images` cron selects this as `priorFailureClass`; `isStalledScanSpent` gives a
// stalled scan up only when it reads 'stalled'.
let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE TABLE "Image" (id int PRIMARY KEY, "scanJobs" jsonb)`);
});
afterAll(() => db.close());

const priorFailureClass = async (scanJobs: Record<string, unknown>) => {
  await db.exec(`TRUNCATE "Image"`);
  await db.query(`INSERT INTO "Image" (id, "scanJobs") VALUES (1, $1)`, [JSON.stringify(scanJobs)]);
  const sql = priorScanFailureClassSql('i');
  const { rows } = await db.query<{ prior: string | null }>(
    `SELECT ${sql.text} AS prior FROM "Image" i WHERE i.id = 1`,
    sql.values
  );
  return rows[0].prior;
};

describe('a scan failure the cron reads as the previous attempt', () => {
  it('is lastFailure once a later attempt failed beside it', async () => {
    expect(
      await priorFailureClass({
        error: { failureClass: 'unknown' },
        lastFailure: { failureClass: 'stalled' },
      })
    ).toBe('stalled');
  });

  it('is none when only the latest attempt failed', async () => {
    expect(await priorFailureClass({ error: { failureClass: 'stalled' } })).toBeNull();
  });

  // A re-send moved the error to lastFailure: that attempt is the one in flight, not an earlier one.
  it('is none while the re-sent attempt is in flight', async () => {
    expect(await priorFailureClass({ lastFailure: { failureClass: 'stalled' } })).toBeNull();
  });
});
