import { PGlite } from '@electric-sql/pglite';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * The migrations that move readers onto "CsamReportListedImage" (20280108130100-130400), applied unmodified to a
 * database missing what each needs: each refuses with the migration to apply first and leaves nothing behind.
 */

const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations'
);
const sql = (dir: string) => readFileSync(path.join(MIGRATIONS, dir, 'migration.sql'), 'utf8');

const TABLE = '20280108130000_csam_report_listed_image';
const GATE = '20280108130100_knights_image_gate_listed_image_table';
const LABEL_VIEWS = '20280108130200_label_store_listed_image_table';
const LABEL_FUNCTIONS = '20280108130250_label_store_listed_image_functions';
const APPEAL = '20280108130300_appeal_record_listed_image_table';
const NSFW = '20280108130400_update_nsfw_levels_new_listed_image_table';

const NO_TABLE = 'apply 20280108130000_csam_report_listed_image first';
const NO_TWIN_PROBE = 'apply 20280108120300_label_store_v3_held_twin_probe first';
const NO_LABEL_VIEWS = 'apply 20280108130200_label_store_listed_image_table first';

let pg: PGlite;
beforeEach(async () => {
  pg = await PGlite.create();
  await pg.exec(`CREATE SCHEMA label_store;`);
});
afterEach(() => pg.close());

/** The migration's error, after rolling back the transaction it left aborted. */
async function refusal(dir: string) {
  const error = await pg.exec(sql(dir)).then(
    () => null,
    (e: Error) => e
  );
  await pg.exec('ROLLBACK;');
  return error?.message ?? 'applied';
}

async function objects() {
  const { rows } = await pg.query<{ name: string }>(`
    SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'label_store')
    UNION ALL
    SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'label_store')
    ORDER BY 1
  `);
  return rows.map((r) => r.name);
}

/** Migration A, applied for real over a stand-in "CsamReport". */
async function listingTable() {
  await pg.exec(
    `CREATE TABLE "CsamReport" ("id" serial PRIMARY KEY, "images" jsonb NOT NULL DEFAULT '[]');`
  );
  await applyCsamReportListing((sql) => pg.exec(sql));
}

describe('migration A without "CsamReport"', () => {
  it('refuses and changes nothing', async () => {
    const before = await objects();
    expect(await refusal(TABLE)).toMatch(/relation "public.CsamReport" does not exist/);
    expect(await objects()).toEqual(before);
  });
});

describe('without "CsamReportListedImage"', () => {
  it.each([GATE, LABEL_VIEWS, APPEAL, NSFW])('%s refuses and changes nothing', async (dir) => {
    const before = await objects();
    expect(await refusal(dir)).toContain(NO_TABLE);
    expect(await objects()).toEqual(before);
  });
});

describe('the label_store views', () => {
  it('refuse over a v3_image_held that 20280108120300 has not rewritten', async () => {
    await listingTable();
    await pg.exec(`CREATE VIEW label_store.v3_image_held AS SELECT 1 AS "imageId";`);
    const before = await objects();
    expect(await refusal(LABEL_VIEWS)).toContain(NO_TWIN_PROBE);
    expect(await objects()).toEqual(before);
  });

  it('refuse while v3_image_held is missing', async () => {
    await listingTable();
    expect(await refusal(LABEL_VIEWS)).toContain(NO_TWIN_PROBE);
  });

  it('get past the guard once v3_image_held carries the twin probe', async () => {
    await listingTable();
    await pg.exec(
      `CREATE VIEW label_store.v3_image_held AS SELECT lpad('7', 3, '0') AS "imageId";`
    );
    // Past the guard, the first view fails on this database's missing tables, not on a prerequisite.
    const error = await refusal(LABEL_VIEWS);
    expect(error).not.toContain('first');
    expect(error).toMatch(/does not exist/);
  });
});

describe('the label_store functions', () => {
  it('refuse until the label_store views read the listing table', async () => {
    await listingTable();
    await pg.exec(`CREATE VIEW label_store.v3_image_held AS SELECT 1 AS "imageId";`);
    const before = await objects();
    expect(await refusal(LABEL_FUNCTIONS)).toContain(NO_LABEL_VIEWS);
    expect(await objects()).toEqual(before);
  });

  it('refuse while v3_image_held is missing', async () => {
    await listingTable();
    expect(await refusal(LABEL_FUNCTIONS)).toContain(NO_LABEL_VIEWS);
  });
});

describe('every migration', () => {
  it.each([TABLE, GATE, LABEL_VIEWS, LABEL_FUNCTIONS, APPEAL, NSFW])(
    '%s runs in one transaction with a lock_timeout',
    (dir) => {
      const text = sql(dir);
      expect(text).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '3s';\n/m);
      expect(text.trimEnd().endsWith('COMMIT;')).toBe(true);
    }
  );
});
