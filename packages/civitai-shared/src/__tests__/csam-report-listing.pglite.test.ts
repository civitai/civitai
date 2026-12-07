import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CSAM_REPORT_LISTING_CHECK_SQL,
  csamReportListingProblem,
  type CsamReportListingCheck,
} from '../csam-report-listing';
import {
  applyCsamReportListing,
  CSAM_REPORT_LISTING_MIGRATION,
} from '../csam-report-listing-harness';
import { LISTED_IMAGE_IDS_SQL } from '../held-media';

const APPEND_ONLY_MIGRATION = fileURLToPath(
  new URL(
    '../../../civitai-db-schema/prisma/migrations/20261112120000_csam_report_append_only/migration.sql',
    import.meta.url
  )
);

/** The production columns of "CsamReport" the append-only guard reads. */
const CSAM_REPORT = `
  CREATE TYPE "CsamReportType" AS ENUM ('Image', 'TrainingData', 'GeneratedImage');
  CREATE TABLE "CsamReport" (
    "id" serial PRIMARY KEY,
    "userId" integer,
    "createdAt" timestamp(3) NOT NULL DEFAULT now(),
    "reportedById" integer NOT NULL DEFAULT 1,
    "reportSentAt" timestamp(3),
    "archivedAt" timestamp(3),
    "contentRemovedAt" timestamp(3),
    "reportId" integer,
    "details" jsonb NOT NULL DEFAULT '{}',
    "images" jsonb NOT NULL DEFAULT '[]',
    "type" "CsamReportType" NOT NULL DEFAULT 'Image'
  );`;

/** What the old reader computed straight from "images": the expansion the table must equal. */
const EXPANDED = `SELECT DISTINCT r.id AS "reportId", listed.id AS "imageId" FROM "CsamReport" r
  CROSS JOIN LATERAL (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.images) = 'array' THEN r.images ELSE '[]'::jsonb END) le
  ) listed
  WHERE listed.id IS NOT NULL`;

let pg: PGlite;

const rows = async <T>(query: string, params: unknown[] = []) =>
  (await pg.query<T>(query, params)).rows;
const tableRows = () =>
  rows<{ reportId: number; imageId: string }>(
    `SELECT "reportId", "imageId" FROM "CsamReportListedImage" ORDER BY 1, 2`
  );
const expandedRows = () =>
  rows<{ reportId: number; imageId: string }>(`SELECT * FROM (${EXPANDED}) e ORDER BY 1, 2`);
const check = async () => (await rows<CsamReportListingCheck>(CSAM_REPORT_LISTING_CHECK_SQL))[0];
const insertReport = async (images: string) =>
  (
    await rows<{ id: number }>(
      `INSERT INTO "CsamReport" (images) VALUES ($1::jsonb) RETURNING id`,
      [images]
    )
  )[0].id;

beforeAll(async () => {
  pg = await PGlite.create();
  await pg.exec(CSAM_REPORT);
  await pg.exec(readFileSync(APPEND_ONLY_MIGRATION, 'utf8'));
  // Rows the backfill must carry.
  await pg.exec(`INSERT INTO "CsamReport" (images) VALUES
    ('[{"id": 11}, 12, "13"]'), ('{"id": 99}'), ('[{"id": 11}, {"id": 11}, 11]')`);
  // The file as written, BEGIN and COMMIT included.
  await pg.exec(readFileSync(CSAM_REPORT_LISTING_MIGRATION, 'utf8'));
});

afterAll(async () => {
  await pg?.close();
});

describe('migration A', () => {
  it('backfills exactly what the reports list', async () => {
    expect(await tableRows()).toEqual(await expandedRows());
    expect((await tableRows()).length).toBe(4);
  });

  it('leaves every trigger ENABLE ALWAYS, the append-only ones included', async () => {
    const enabled = await rows<{ tgname: string; tgenabled: string }>(
      `SELECT tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname`
    );
    expect(enabled).toEqual(
      [
        'CsamReportAudit_refuse_change',
        'CsamReportAudit_refuse_truncate',
        'CsamReportListedImage_refuse_direct',
        'CsamReportListedImage_refuse_truncate',
        'CsamReport_guard_sent',
        'CsamReport_refuse_truncate',
        'CsamReport_sync_listed_images',
        'CsamReport_sync_listed_images_update',
      ]
        .sort()
        .map((tgname) => ({
          tgname,
          tgenabled: tgname.startsWith('CsamReportAudit') ? 'O' : 'A',
        }))
    );
  });

  it('reads clean on the release check', async () => {
    expect(await check()).toEqual({ missingTriggers: [], missingRows: [], extraRows: [] });
  });
});

describe('the sync trigger', () => {
  beforeEach(async () => {
    await pg.exec(`DELETE FROM "CsamReport" WHERE "reportSentAt" IS NULL`);
  });

  it.each([
    ['object form', '[{"id": 5}]'],
    ['scalar string', '["5"]'],
    ['numeric JSON scalar', '[5]'],
    ['non-array images', '{"id": 5}'],
    ['JSON null images', 'null'],
    ['null element', '[null]'],
    ['object without id', '[{"url": "x"}]'],
    ['nested object as id', '[{"id": {"id": 5}}]'],
    ['non-numeric id', '["abc"]'],
    ['leading zeros', '["007"]'],
    ['negative id', '[-5]'],
    ['19 digits', '["1234567890123456789"]'],
    ['duplicate listing', '[5, 5, {"id": 5}, "5"]'],
    ['mixed forms', '[{"id": 1}, 2, "3", {"id": "4"}, null, true]'],
    ['a 5 kB id', JSON.stringify(['9'.repeat(5000)])],
    ['a 5 kB id, twice', JSON.stringify(['9'.repeat(5000), { id: '9'.repeat(5000) }])],
  ])(
    'commits a report whose images are: %s, and the table equals the expansion',
    async (_, images) => {
      await insertReport(images);
      expect(await tableRows()).toEqual(await expandedRows());
      expect(await check()).toEqual({ missingTriggers: [], missingRows: [], extraRows: [] });
    }
  );

  it('keeps the id as a number only when it is canonical decimal', async () => {
    const id = await insertReport(
      '["0", "007", "-5", "-0", "abc", "1234567890123456789", "123456789012345678", 42]'
    );
    const nums = await rows<{ imageId: string; imageIdNum: string | null }>(
      `SELECT "imageId", "imageIdNum"::text FROM "CsamReportListedImage" WHERE "reportId" = $1 ORDER BY 1`,
      [id]
    );
    expect(Object.fromEntries(nums.map((r) => [r.imageId, r.imageIdNum]))).toEqual({
      '0': '0',
      '007': null,
      '-5': '-5',
      '-0': null,
      abc: null,
      '1234567890123456789': null,
      '123456789012345678': '123456789012345678',
      '42': '42',
    });
  });

  it('keeps the id as LISTED_IMAGE_IDS_SQL reads it, digits only, leading zeros and all', async () => {
    const id = await insertReport(
      '["0", "007", "-5", "abc", "1234567890123456789", "123456789012345678", 42]'
    );
    const digits = await rows<{ imageId: string; imageIdDigits: string | null }>(
      `SELECT "imageId", "imageIdDigits"::text FROM "CsamReportListedImage" WHERE "reportId" = $1 ORDER BY 1`,
      [id]
    );
    // The same ids LISTED_IMAGE_IDS_SQL reads from this report's rows.
    const listed = await rows<{ id: string | null }>(
      `SELECT x.id::text FROM (${LISTED_IMAGE_IDS_SQL} WHERE rl_ids."reportId" = $1) x(id) WHERE x.id IS NOT NULL`,
      [id]
    );
    expect(Object.fromEntries(digits.map((r) => [r.imageId, r.imageIdDigits]))).toEqual({
      '0': '0',
      '007': '7',
      '-5': null,
      abc: null,
      '1234567890123456789': null,
      '123456789012345678': '123456789012345678',
      '42': '42',
    });
    expect(listed.map((r) => r.id).sort()).toEqual(['0', '123456789012345678', '42', '7']);
  });

  it('follows an update that adds and removes images, and a delete', async () => {
    const id = await insertReport('[1, 2]');
    await pg.query(`UPDATE "CsamReport" SET images = '[2, {"id": 3}]' WHERE id = $1`, [id]);
    expect((await tableRows()).map((r) => r.imageId)).toEqual(['2', '3']);
    await pg.query(`UPDATE "CsamReport" SET images = '[]' WHERE id = $1`, [id]);
    expect(await tableRows()).toEqual([]);
    await pg.query(`UPDATE "CsamReport" SET images = '[7]' WHERE id = $1`, [id]);
    await pg.query(`DELETE FROM "CsamReport" WHERE id = $1`, [id]);
    expect(await tableRows()).toEqual([]);
  });

  it('does not run on an update that leaves images alone', async () => {
    const id = await insertReport('[1]');
    await pg.exec(
      `ALTER TABLE "CsamReportListedImage" DISABLE TRIGGER "CsamReportListedImage_refuse_direct"`
    );
    try {
      // A row only a run of the trigger would remove: it deletes the report's rows before re-inserting.
      await pg.query(
        `INSERT INTO "CsamReportListedImage" ("reportId", "imageId") VALUES ($1, 'marker')`,
        [id]
      );
      await pg.query(`UPDATE "CsamReport" SET details = '{"a": 1}' WHERE id = $1`, [id]);
      expect((await tableRows()).map((r) => r.imageId)).toEqual(['1', 'marker']);
      await pg.query(`UPDATE "CsamReport" SET images = '[1]' WHERE id = $1`, [id]);
      expect((await tableRows()).map((r) => r.imageId)).toEqual(['1', 'marker']);
      await pg.query(`UPDATE "CsamReport" SET images = '[1, 1]' WHERE id = $1`, [id]);
      expect((await tableRows()).map((r) => r.imageId)).toEqual(['1']);
    } finally {
      await pg.exec(
        `ALTER TABLE "CsamReportListedImage" ENABLE ALWAYS TRIGGER "CsamReportListedImage_refuse_direct"`
      );
    }
  });

  it('follows a change of report id', async () => {
    const id = await insertReport('[1]');
    await pg.query(`UPDATE "CsamReport" SET id = $2 WHERE id = $1`, [id, id + 1000]);
    expect(await tableRows()).toEqual([{ reportId: id + 1000, imageId: '1' }]);
    await pg.query(`UPDATE "CsamReport" SET id = $2, images = '[2]' WHERE id = $1`, [
      id + 1000,
      id + 2000,
    ]);
    expect(await tableRows()).toEqual([{ reportId: id + 2000, imageId: '2' }]);
  });

  it('still syncs in a replica-mode session', async () => {
    await pg.exec(`SET session_replication_role = replica`);
    try {
      const id = await insertReport('[8]');
      expect(await tableRows()).toEqual([{ reportId: id, imageId: '8' }]);
      await pg.query(`UPDATE "CsamReport" SET images = '[9]' WHERE id = $1`, [id]);
      expect(await tableRows()).toEqual([{ reportId: id, imageId: '9' }]);
    } finally {
      await pg.exec(`SET session_replication_role = origin`);
    }
  });
});

describe('the guards', () => {
  let id: number;
  beforeAll(async () => {
    id = await insertReport('[21]');
  });

  it.each([
    ['INSERT', `INSERT INTO "CsamReportListedImage" ("reportId", "imageId") VALUES (1, '1')`],
    ['UPDATE', `UPDATE "CsamReportListedImage" SET "imageId" = 'x'`],
    ['DELETE', `DELETE FROM "CsamReportListedImage"`],
    ['TRUNCATE', `TRUNCATE "CsamReportListedImage"`],
  ])('refuse a direct %s, also in a replica-mode session', async (_, statement) => {
    const before = await tableRows();
    await expect(pg.exec(statement)).rejects.toThrow(/written only by the triggers/);
    await pg.exec(`SET session_replication_role = replica`);
    try {
      await expect(pg.exec(statement)).rejects.toThrow(/written only by the triggers/);
    } finally {
      await pg.exec(`SET session_replication_role = origin`);
    }
    expect(await tableRows()).toEqual(before);
    expect(before.some((r) => r.reportId === id)).toBe(true);
  });

  it('keep the append-only guard live in a replica-mode session', async () => {
    const sent = (
      await rows<{ id: number }>(
        `INSERT INTO "CsamReport" (images, "reportSentAt") VALUES ('[31]', now()) RETURNING id`
      )
    )[0].id;
    await pg.exec(`SET session_replication_role = replica`);
    try {
      await expect(
        pg.query(`UPDATE "CsamReport" SET images = '[]' WHERE id = $1`, [sent])
      ).rejects.toThrow(/was sent/);
      await expect(pg.exec(`TRUNCATE "CsamReport" CASCADE`)).rejects.toThrow(/cannot be truncated/);
    } finally {
      await pg.exec(`SET session_replication_role = origin`);
    }
  });
});

describe('the release check', () => {
  const restore = async () => {
    for (const statement of [
      `ALTER TABLE "CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_sync_listed_images"`,
      `ALTER TABLE "CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_sync_listed_images_update"`,
      `DELETE FROM "CsamReport" WHERE "reportSentAt" IS NULL`,
    ])
      await pg.exec(statement);
    expect(await check()).toEqual({ missingTriggers: [], missingRows: [], extraRows: [] });
  };

  it('names a report the table missed, and the disabled trigger', async () => {
    try {
      await pg.exec(`ALTER TABLE "CsamReport" DISABLE TRIGGER "CsamReport_sync_listed_images"`);
      const id = await insertReport('[41]');
      const result = await check();
      expect(result).toEqual({
        missingTriggers: ['CsamReport_sync_listed_images'],
        missingRows: [id],
        extraRows: [],
      });
      expect(csamReportListingProblem(result)).toMatch(
        new RegExp(`missing: ${id}$|missing: ${id};`)
      );
      expect(csamReportListingProblem(result)).not.toContain('41');
    } finally {
      await restore();
    }
  });

  it('names a report whose removed image the table kept', async () => {
    const id = await insertReport('[51, 52]');
    try {
      await pg.exec(
        `ALTER TABLE "CsamReport" DISABLE TRIGGER "CsamReport_sync_listed_images_update"`
      );
      await pg.query(`UPDATE "CsamReport" SET images = '[51]' WHERE id = $1`, [id]);
      expect(await check()).toEqual({
        missingTriggers: ['CsamReport_sync_listed_images_update'],
        missingRows: [],
        extraRows: [id],
      });
    } finally {
      await restore();
    }
  });

  it('counts a trigger ENABLEd but not ALWAYS as missing', async () => {
    try {
      await pg.exec(`ALTER TABLE "CsamReport" ENABLE TRIGGER "CsamReport_sync_listed_images"`);
      expect((await check()).missingTriggers).toEqual(['CsamReport_sync_listed_images']);
    } finally {
      await restore();
    }
  });

  it('is the body of csam_report_listing_check() in the migration, as written', () => {
    const body =
      /-- begin: generated CSAM_REPORT_LISTING_CHECK_SQL\r?\n([\s\S]*?)\r?\n-- end: generated CSAM_REPORT_LISTING_CHECK_SQL/.exec(
        readFileSync(CSAM_REPORT_LISTING_MIGRATION, 'utf8')
      );
    expect(body?.[1]).toBe(CSAM_REPORT_LISTING_CHECK_SQL);
  });

  it('answers counts through csam_report_listing_check(), never ids', async () => {
    await pg.exec(`ALTER TABLE "CsamReport" DISABLE TRIGGER "CsamReport_sync_listed_images"`);
    try {
      await pg.query(`INSERT INTO "CsamReport" (images) VALUES ('[{"id": 990987654}]')`);
      expect((await pg.query(`SELECT * FROM csam_report_listing_check()`)).rows[0]).toEqual({
        missingTriggers: ['CsamReport_sync_listed_images'],
        missingRows: 1,
        extraRows: 0,
      });
    } finally {
      await pg.exec(
        `ALTER TABLE "CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_sync_listed_images"`
      );
    }
  });

  it('reads its live side from the reports alone', async () => {
    const live = CSAM_REPORT_LISTING_CHECK_SQL.split('EXCEPT');
    expect(live.length).toBe(3);
    // Each EXCEPT pairs the table with an expansion that never reads it.
    expect(
      CSAM_REPORT_LISTING_CHECK_SQL.match(/csam_report_image_listings\(r\.images\)/g)
    ).toHaveLength(2);
    expect(CSAM_REPORT_LISTING_CHECK_SQL.match(/FROM "CsamReportListedImage"/g)).toHaveLength(2);
  });

  it('errors, rather than reading clean, when the table is gone', async () => {
    const other = await PGlite.create();
    try {
      await other.exec(CSAM_REPORT);
      await expect(other.query(CSAM_REPORT_LISTING_CHECK_SQL)).rejects.toThrow();
    } finally {
      await other.close();
    }
  });
});

describe('applyCsamReportListing', () => {
  it('applies to a stand-in without the append-only triggers, inside a transaction', async () => {
    const other = await PGlite.create();
    try {
      await other.exec(
        `CREATE TABLE "CsamReport" ("id" serial PRIMARY KEY, "userId" integer, "images" jsonb NOT NULL DEFAULT '[]', "details" jsonb)`
      );
      await other.exec(`INSERT INTO "CsamReport" (images) VALUES ('[1]')`);
      await other.transaction(async (tx) => {
        await applyCsamReportListing((sql) => tx.exec(sql));
      });
      await other.exec(`INSERT INTO "CsamReport" (images) VALUES ('[2]')`);
      expect(
        (await other.query(`SELECT "imageId" FROM "CsamReportListedImage" ORDER BY 1`)).rows
      ).toEqual([{ imageId: '1' }, { imageId: '2' }]);
      expect((await other.query(CSAM_REPORT_LISTING_CHECK_SQL)).rows[0]).toEqual({
        missingTriggers: [],
        missingRows: [],
        extraRows: [],
      });
      await other.exec(`TRUNCATE "CsamReport" CASCADE`);
      expect((await other.query(`SELECT 1 FROM "CsamReportListedImage"`)).rows).toEqual([]);
    } finally {
      await other.close();
    }
  });

  // Suites on a real database run in their own schema with search_path set to it.
  it('applies in the schema on the search_path, not public', async () => {
    const other = await PGlite.create();
    try {
      await other.exec(`CREATE SCHEMA suite; SET search_path = suite;
        CREATE TABLE "CsamReport" ("id" serial PRIMARY KEY, "images" jsonb NOT NULL DEFAULT '[]')`);
      await other.exec(`INSERT INTO "CsamReport" (images) VALUES ('[1]')`);
      await applyCsamReportListing((sql) => other.exec(sql));
      await applyCsamReportListing((sql) => other.exec(sql));
      await other.exec(`INSERT INTO "CsamReport" (images) VALUES ('["007"]')`);
      expect(
        (await other.query(`SELECT "imageId" FROM suite."CsamReportListedImage" ORDER BY 1`)).rows
      ).toEqual([{ imageId: '007' }, { imageId: '1' }]);
      await expect(other.exec(`DELETE FROM suite."CsamReportListedImage"`)).rejects.toThrow();
      const { rows } = await other.query(
        `SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relname = 'CsamReportListedImage'`
      );
      expect(rows).toEqual([{ nspname: 'suite' }]);
    } finally {
      await other.close();
    }
  });
});

const LISTED_IDS_MIGRATION = fileURLToPath(
  new URL(
    '../../../civitai-db-schema/prisma/migrations/20280108120000_csam_report_listed_ids_idx/migration.sql',
    import.meta.url
  )
);

describe('parity with csam_report_listed_ids', () => {
  // Every listing form the readers have met: object ids, bare numbers, strings, zero-padded, signed, decimal,
  // non-numeric, null, nested, over 18 digits, duplicates, and images that are not an array.
  const IMAGES = [
    '[{"id": 7}, "007", 7, "0", {"id": "42"}]',
    '["14.0", "-3", "abc", null, {"x": 1}, {"id": null}, [1], true, 42.5]',
    '"not-an-array"',
    '{"id": 5}',
    '["1234567890123456789", "123456789012345678", "000000000000000000123"]',
    '[]',
  ];
  const parity = (db: PGlite) =>
    db.query<{ id: number; old: string; table: string }>(`
      SELECT r.id, public.csam_report_listed_ids(r.images)::text AS old,
        COALESCE((
          SELECT array_agg(DISTINCT li."imageIdDigits" ORDER BY li."imageIdDigits")
          FROM "CsamReportListedImage" li WHERE li."reportId" = r.id AND li."imageIdDigits" IS NOT NULL
        ), '{}')::text AS "table"
      FROM "CsamReport" r ORDER BY r.id`);

  it("holds for the backfill and the triggers: each report's digit ids are the old function's", async () => {
    const db = await PGlite.create();
    try {
      await db.exec(CSAM_REPORT);
      await db.exec(readFileSync(LISTED_IDS_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', ''));
      // Half the reports exist before the table (the backfill carries them), half are filed after (the trigger).
      const insert = (images: string) =>
        db.query(`INSERT INTO "CsamReport" (images) VALUES ($1::jsonb)`, [images]);
      for (const images of IMAGES) await insert(images);
      await applyCsamReportListing((sql) => db.exec(sql));
      for (const images of IMAGES) await insert(images);

      const { rows } = await parity(db);
      expect(rows).toHaveLength(IMAGES.length * 2);
      for (const row of rows) expect(row.table, `report ${row.id}`).toBe(row.old);
      // Not a parity of empties: the fixture lists ids the two forms disagree on.
      expect(rows.map((r) => r.old)).toContain('{0,7,42}');
      expect(rows.map((r) => r.old)).toContain('{123456789012345678}');
    } finally {
      await db.close();
    }
  });
});

describe('privileges on the table', () => {
  const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

  it('reads for exactly the roles that read "CsamReport", and writes for nobody, whatever default privileges grant', async () => {
    const db = await PGlite.create();
    try {
      await db.exec(CSAM_REPORT);
      await db.exec(`
        CREATE ROLE report_reader; CREATE ROLE app_writer; CREATE ROLE stranger;
        GRANT SELECT ON "CsamReport" TO report_reader;
        GRANT SELECT, INSERT, UPDATE ON "CsamReport" TO app_writer;
        -- As production's default privileges do: every table created from here on is writable by these roles.
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO app_writer, stranger;
      `);
      await applyCsamReportListing((sql) => db.exec(sql));

      const held = async (role: string) =>
        (
          await db.query<{ privilege: string }>(
            `SELECT p AS privilege FROM unnest($1::text[]) p
             WHERE has_table_privilege($2, 'public."CsamReportListedImage"', p) ORDER BY 1`,
            [PRIVILEGES, role]
          )
        ).rows.map((r) => r.privilege);
      expect(await held('report_reader')).toEqual(['SELECT']);
      expect(await held('app_writer')).toEqual(['SELECT']);
      expect(await held('stranger')).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
