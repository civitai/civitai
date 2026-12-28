import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { KNIGHTS_APP_ROLE } from '../../test/knights-app-grants';
import { createQueueDb } from '../../test/pglite-kysely';
import { csamReportListingReady } from './csam-report-listing-ready';

let pg: PGlite;
let db: Kysely<DB>;

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
});
afterAll(() => pg.close());
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await pg.exec(`
    ALTER TABLE "CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_sync_listed_images";
    GRANT EXECUTE ON FUNCTION csam_report_listing_check() TO ${KNIGHTS_APP_ROLE};
    TRUNCATE "CsamReport" RESTART IDENTITY CASCADE;`);
});

const listing = (imageId: number) =>
  pg.query(
    `INSERT INTO "CsamReport" ("userId","images") VALUES (41, jsonb_build_array(jsonb_build_object('id',$1::int)))`,
    [imageId]
  );

describe('csamReportListingReady', () => {
  it('is ready when the table matches the reports, read as the Knights role', async () => {
    await listing(10);
    expect(await csamReportListingReady(db)).toBe(true);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('is not ready when a report listing is missing from the table, and logs a count, not an id', async () => {
    await pg.exec(`ALTER TABLE "CsamReport" DISABLE TRIGGER "CsamReport_sync_listed_images"`);
    await listing(990987654);
    expect(await csamReportListingReady(db)).toBe(false);
    const logged = vi.mocked(console.error).mock.calls.flat().join(' ');
    expect(logged).toMatch(/1 reports with listings missing/);
    expect(logged).toMatch(/CsamReport_sync_listed_images/);
    expect(logged).not.toContain('990987654');
  });

  it('is not ready when the Knights role cannot run the check', async () => {
    await pg.exec(
      `REVOKE EXECUTE ON FUNCTION csam_report_listing_check() FROM ${KNIGHTS_APP_ROLE}`
    );
    expect(await csamReportListingReady(db)).toBe(false);
  });
});
