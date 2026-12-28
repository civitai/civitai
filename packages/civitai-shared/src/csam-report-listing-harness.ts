import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Test harnesses only. The migration that creates "CsamReportListedImage", its triggers and guards. A harness whose
 * code under test reads a CsamReport listing (held-media.ts) applies it with `applyCsamReportListing`, after creating
 * its "CsamReport" stand-in; one that does not gets `relation "CsamReportListedImage" does not exist`. Nothing else may
 * create the table (the `csam-report-listed-image-only-from-migration` convention guard), so no harness tests against a
 * copy without the triggers.
 */
export const CSAM_REPORT_LISTING_MIGRATION = findMigration();

/**
 * Found from the working directory up, not from this file's URL: event-engine, which compiles to CommonJS, typechecks
 * this file too, and `import.meta` does not compile there.
 */
function findMigration(): string {
  const relative =
    'packages/civitai-db-schema/prisma/migrations/20280108130000_csam_report_listed_image/migration.sql';
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, relative);
    if (existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) throw new Error(`${relative} not found above ${process.cwd()}`);
  }
}

const EXISTING_TRIGGERS =
  /-- begin: existing CsamReport triggers\n[\s\S]*?-- end: existing CsamReport triggers\n/;

/**
 * The migration as a harness runs it: without its own BEGIN/COMMIT (a harness may already be in a transaction), and
 * ENABLE ALWAYS on the append-only triggers only where the stand-in has them. Where the stand-in has no
 * `CsamReport_refuse_truncate`, a harness resets it with `TRUNCATE "CsamReport" CASCADE`, which reaches the listing
 * table; there its truncate guard becomes a no-op of the same name (so the readiness check still reads clean), as
 * production cannot truncate "CsamReport" at all.
 */
function migrationAsHarnessSql(): string {
  const migration = readFileSync(CSAM_REPORT_LISTING_MIGRATION, 'utf8');
  const block = EXISTING_TRIGGERS.exec(migration);
  if (!block)
    throw new Error('csam_report_listed_image migration: existing-triggers block not found');
  const statements = [...block[0].matchAll(/ENABLE ALWAYS TRIGGER "([^"]+)";/g)].map(
    ([statement, name]) =>
      `IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '${name}' AND tgrelid = 'public."CsamReport"'::regclass) THEN
    ALTER TABLE public."CsamReport" ${statement}
  END IF;`
  );
  const harness = migration
    .replace(
      EXISTING_TRIGGERS,
      `DO $harness$ BEGIN\n  ${statements.join('\n  ')}\nEND $harness$;\n`
    )
    .replace(/^BEGIN;$/m, '')
    .replace(
      /^COMMIT;$/m,
      `DO $harness$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'CsamReport_refuse_truncate' AND tgrelid = 'public."CsamReport"'::regclass) THEN
    CREATE FUNCTION public.csam_report_listed_image_harness_truncate() RETURNS trigger LANGUAGE plpgsql AS
      'BEGIN RETURN NULL; END';
    DROP TRIGGER "CsamReportListedImage_refuse_truncate" ON public."CsamReportListedImage";
    CREATE TRIGGER "CsamReportListedImage_refuse_truncate" BEFORE TRUNCATE ON public."CsamReportListedImage"
      FOR EACH STATEMENT EXECUTE FUNCTION public.csam_report_listed_image_harness_truncate();
    ALTER TABLE public."CsamReportListedImage" ENABLE ALWAYS TRIGGER "CsamReportListedImage_refuse_truncate";
  END IF;
END $harness$;`
    );
  // A harness on a real database may run in its own schema (search_path set to it), so every `public.` and the pinned
  // search_paths name a placeholder that `csamReportListingSql` fills with current_schema(). Role PUBLIC is upper case.
  if (harness.includes(SCHEMA))
    throw new Error(`csam_report_listed_image migration: holds ${SCHEMA}`);
  return harness.replace(/\bpublic(?=[.,])/g, SCHEMA);
}

const SCHEMA = '__harness_schema__';

/**
 * The migration run only where the listing table is missing, so a shared schema (`WITHHELD_TABLES_SQL`,
 * `imageUseTablesSql`) can carry it and a harness that also applies it does not fail.
 */
export function csamReportListingSql(): string {
  const sql = migrationAsHarnessSql();
  if (sql.includes('$listing_do$') || sql.includes('$listing_sql$'))
    throw new Error('csam_report_listed_image migration: holds a harness dollar-quote tag');
  return `DO $listing_do$ BEGIN
  IF to_regclass(format('%I."CsamReportListedImage"', current_schema())) IS NULL THEN
    EXECUTE replace($listing_sql$${sql}$listing_sql$, '${SCHEMA}', quote_ident(current_schema()));
  END IF;
END $listing_do$;`;
}

/** Creates the listing table, its function and triggers over the harness's "CsamReport". */
export async function applyCsamReportListing(exec: (sql: string) => Promise<unknown>) {
  await exec(csamReportListingSql());
}
