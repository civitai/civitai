// Test harnesses for the document store: an in-process PGlite (always available)
// and a real Postgres server (when APPDATA_TEST_DATABASE_URL names one). Both
// apply the REAL migration file, unmodified, and the store always connects as
// the migration's `appdata_rw` role (it refuses a superuser). The PGlite harness
// can additionally DISABLE row-level security on the tables after migrating, so
// a suite exercises the module's own predicates alone.
import { readFileSync } from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { Client } from 'pg';
import type { DocStoreClient, DocStoreDb } from '~/server/services/apps/doc-store';
import {
  APPDATA_SCHEMA_TABLES,
  isAccountWipeStatement,
  isAppPurgeStatement,
  isRaterLookupStatement,
  isReviewMaintenanceStatement,
  scanStatement,
} from './doc-store.sql-scan';

export const MIGRATION_UP = path.resolve(
  __dirname,
  '../migrations/20261013120000_appdata_document_store.sql'
);
export const MIGRATION_DOWN = path.resolve(
  __dirname,
  '../migrations/20261013120000_appdata_document_store.down.sql'
);
/** The app-purge enumeration policy, applied after the document-store migration. */
export const MIGRATION_APP_PURGE_UP = path.resolve(
  __dirname,
  '../migrations/20261102120000_appdata_app_purge.sql'
);
export const MIGRATION_APP_PURGE_DOWN = path.resolve(
  __dirname,
  '../migrations/20261102120000_appdata_app_purge.down.sql'
);
/** The `doc.schema_major` column. Off by default: a suite opts in, as an environment would. */
export const MIGRATION_SCHEMA_MAJOR_UP = path.resolve(
  __dirname,
  '../migrations/20261106130000_appdata_doc_schema_major.sql'
);
/** The partial index of unstamped documents (needs the `schema_major` column). */
export const MIGRATION_UNSTAMPED_IDX = path.resolve(
  __dirname,
  '../migrations/20261130120000_appdata_doc_unstamped_idx.sql'
);
export const MIGRATION_SCHEMA_MAJOR_DOWN = path.resolve(
  __dirname,
  '../migrations/20261106130000_appdata_doc_schema_major.down.sql'
);

/** The content-level columns on doc. Off by default: a suite opts in, as an environment would. */
export const MIGRATION_DOC_LEVELS_UP = path.resolve(
  __dirname,
  '../migrations/20261116120000_appdata_doc_levels.sql'
);
export const MIGRATION_DOC_LEVELS_DOWN = path.resolve(
  __dirname,
  '../migrations/20261116120000_appdata_doc_levels.down.sql'
);

/** The rater's rating id and lookup policy. Off by default: a suite opts in. */
export const MIGRATION_DOC_RATING_ID_UP = path.resolve(
  __dirname,
  '../migrations/20261118120000_appdata_doc_rating_id.sql'
);
export const MIGRATION_DOC_RATING_ID_DOWN = path.resolve(
  __dirname,
  '../migrations/20261118120000_appdata_doc_rating_id.down.sql'
);

/**
 * The `doc.record_id` column with its `gen_random_uuid()` default, and its unique index (built
 * CONCURRENTLY; PGlite accepts the shipped file as is). ON by default, so every PGlite suite runs
 * the store against a table that has the column, as an environment will once it is applied.
 */
export const MIGRATION_RECORD_ID_UP = path.resolve(
  __dirname,
  '../migrations/20261119120000_appdata_doc_record_id.sql'
);
export const MIGRATION_RECORD_ID_UNIQUE = path.resolve(
  __dirname,
  '../migrations/20261119120200_appdata_doc_record_id_unique.sql'
);
/**
 * The (removed) mark sequence: the `mark_head` table and the `mark_seq` column of `doc_tally`. The
 * store no longer names either (docs/app-storage-generic-core.md, rollout step 5); it is applied ON
 * by default only so every suite runs against the schema environments hold until the hand-applied
 * cleanup drops it. `markHead: false` builds the schema without it.
 */
export const MIGRATION_MARK_HEAD_UP = path.resolve(
  __dirname,
  '../migrations/20261122120000_appdata_mark_head.sql'
);
export const MIGRATION_MARK_HEAD_DOWN = path.resolve(
  __dirname,
  '../migrations/20261122120000_appdata_mark_head.down.sql'
);

/**
 * The maintenance-run table (mark migrations and per-collection purges). ON by default, so every
 * suite runs the store as an environment will once it is applied; a suite opts out
 * (`maintRun: false`) to run the store as before it is.
 */
export const MIGRATION_MAINT_RUN_UP = path.resolve(
  __dirname,
  '../migrations/20261123120000_appdata_maint_run.sql'
);
export const MIGRATION_MAINT_RUN_DOWN = path.resolve(
  __dirname,
  '../migrations/20261123120000_appdata_maint_run.down.sql'
);

/** The closed-keys table. ON by default; a suite opts out (`docClosed: false`). */
export const MIGRATION_DOC_CLOSED_UP = path.resolve(
  __dirname,
  '../migrations/20261210143000_appdata_doc_closed.sql'
);
export const MIGRATION_DOC_CLOSED_DOWN = path.resolve(
  __dirname,
  '../migrations/20261210143000_appdata_doc_closed.down.sql'
);

/** The batched backfill of `doc.record_id` (a data script; never applied by the harness). */
export const MIGRATION_RECORD_ID_BACKFILL = path.resolve(
  __dirname,
  '../migrations/20261119120100_appdata_doc_record_id_backfill.sql'
);

export type Row = Record<string, unknown>;

export type StatementRecord = {
  sql: string;
  params: unknown[];
  app: string;
  ns: string;
  /** The `statement_timeout` its transaction's BEGIN set, when it set one. */
  statementTimeoutMs?: number;
};

export type Harness = {
  label: string;
  /** Whether row-level security is enabled on the tables (store connections are always `appdata_rw`). */
  rls: boolean;
  concurrent: boolean;
  db: DocStoreDb;
  /** Superuser query, RLS bypassed — for seeding and asserting. */
  raw(sql: string, params?: unknown[]): Promise<Row[]>;
  /** A store connection as an arbitrary role (null = the superuser) — for the role check. */
  dbAs(role: string | null): DocStoreDb;
  /** A connection as `appdata_rw` with no store involvement — for RLS probes. */
  rawAsRole(): Promise<{
    query(sql: string, params?: unknown[]): Promise<Row[]>;
    close(): Promise<void>;
  }>;
  /** Every statement the store sent, with the app/ns its transaction was bound to. */
  statements: StatementRecord[];
  /** Isolation-shape violations seen at runtime (statement text + params). */
  violations: string[];
  close(): Promise<void>;
};

const BEGIN_SETTINGS =
  /^BEGIN; SELECT set_config\('appdata\.app_id', '([^']*)', true\), set_config\('appdata\.ns', '([^']*)', true\), set_config\('lock_timeout', '[0-9]+s', true\)(?:, set_config\('statement_timeout', '([0-9]+)ms', true\))?$/;
/** The store's review-maintenance transaction: no namespace, maintenance on, app id or none. */
const BEGIN_MAINTENANCE =
  /^BEGIN; SELECT set_config\('appdata\.app_id', '([^']*)', true\), set_config\('appdata\.ns', '', true\), set_config\('appdata\.review_maintenance', 'on', true\), set_config\('lock_timeout', '[0-9]+s', true\)$/;
/** The store's account-wipe enumeration transaction: no app or namespace, one user id. */
const BEGIN_ACCOUNT_WIPE =
  /^BEGIN; SELECT set_config\('appdata\.app_id', '', true\), set_config\('appdata\.ns', '', true\), set_config\('appdata\.account_wipe_uid', '([1-9][0-9]*)', true\), set_config\('lock_timeout', '[0-9]+s', true\)$/;
/** The store's app-purge enumeration transaction: no app or namespace bound, one app id. */
const BEGIN_APP_PURGE =
  /^BEGIN; SELECT set_config\('appdata\.app_id', '', true\), set_config\('appdata\.ns', '', true\), set_config\('appdata\.app_purge_id', '([^']+)', true\), set_config\('lock_timeout', '[0-9]+s', true\)$/;
/** The store's rater-lookup transaction: no app or namespace bound, one rating id (0 = none). */
const BEGIN_RATER_LOOKUP =
  /^BEGIN; SELECT set_config\('appdata\.app_id', '', true\), set_config\('appdata\.ns', '', true\), set_config\('appdata\.rater_lookup_id', '([0-9]+)', true\), set_config\('lock_timeout', '[0-9]+s', true\)$/;
/** The rater's readiness check: a catalog read, no appdata table. */
const RATER_POLICY_CHECK = /^SELECT count\(\*\)::int AS n FROM pg_catalog\.pg_policies pp\b/;
/** The app-purge enumeration's policy check: a catalog read, no appdata table. */
const APP_PURGE_POLICY_CHECK = /^SELECT count\(\*\)::int AS n FROM pg_catalog\.pg_policies pp\b/;

/**
 * Wrap a store client so every statement is recorded and checked: the settings
 * bound by BEGIN are remembered, and each later statement touching an appdata
 * table must pass the static shape scan AND carry exactly those values as $1/$2.
 * This is the runtime half of the isolation guard — it sees the SQL the list
 * builder assembles, which no static scan can.
 */
function recording(inner: DocStoreClient, h: Pick<Harness, 'statements' | 'violations'>) {
  let bound: {
    app: string;
    ns: string;
    maintenance: boolean;
    statementTimeoutMs?: number;
    /** The user id an account-wipe enumeration transaction is bound to. */
    wipeUid?: number;
    /** The app id an app-purge enumeration transaction is bound to. */
    purgeApp?: string;
    /** The rating id a rater-lookup transaction is bound to. */
    lookupId?: number;
  } | null = null;
  const client: DocStoreClient = {
    async query(sql, params) {
      const m = BEGIN_SETTINGS.exec(sql);
      const mm = BEGIN_MAINTENANCE.exec(sql);
      const mw = BEGIN_ACCOUNT_WIPE.exec(sql);
      const mp = BEGIN_APP_PURGE.exec(sql);
      const ml = BEGIN_RATER_LOOKUP.exec(sql);
      if (m) {
        bound = {
          app: m[1],
          ns: m[2],
          maintenance: false,
          ...(m[3] === undefined ? {} : { statementTimeoutMs: Number(m[3]) }),
        };
      } else if (ml) bound = { app: '', ns: '', maintenance: false, lookupId: Number(ml[1]) };
      else if (mp) bound = { app: '', ns: '', maintenance: false, purgeApp: mp[1] };
      else if (mm) bound = { app: mm[1], ns: '', maintenance: true };
      else if (mw) bound = { app: '', ns: '', maintenance: false, wipeUid: Number(mw[1]) };
      else if (sql === 'COMMIT' || sql === 'ROLLBACK') bound = null;
      else if (/appdata/i.test(sql)) {
        const p = params ?? [];
        if (!bound) h.violations.push(`statement outside a bound transaction: ${sql}`);
        else if (isRaterLookupStatement(sql) || bound.lookupId !== undefined) {
          h.statements.push({ sql, params: p, app: '', ns: '' });
          // The lookup (and the readiness check) runs only in its own transaction, keyed on the
          // bound rating id as $1.
          if (bound.lookupId === undefined) {
            h.violations.push(`rater-lookup statement outside its transaction: ${sql}`);
          } else if (RATER_POLICY_CHECK.test(sql)) {
            // No parameters, no appdata table.
          } else if (!isRaterLookupStatement(sql)) {
            h.violations.push(
              `statement other than the lookup in a rater-lookup transaction: ${sql}`
            );
          } else if (p[0] !== bound.lookupId) {
            h.violations.push(`$1 does not match the bound rating id: ${sql}`);
          }
        } else if (isAppPurgeStatement(sql) || bound.purgeApp !== undefined) {
          h.statements.push({ sql, params: p, app: bound.purgeApp ?? '', ns: '' });
          // The enumeration (and its policy check) runs only in its own transaction, keyed on
          // the bound app as $1.
          if (bound.purgeApp === undefined) {
            h.violations.push(`app-purge statement outside its transaction: ${sql}`);
          } else if (APP_PURGE_POLICY_CHECK.test(sql)) {
            // No parameters, no appdata table.
          } else if (!isAppPurgeStatement(sql)) {
            h.violations.push(
              `statement other than the enumeration in an app-purge transaction: ${sql}`
            );
          } else if (p[0] !== bound.purgeApp) {
            h.violations.push(`$1 does not match the bound app-purge app: ${sql}`);
          }
        } else if (isAccountWipeStatement(sql) || bound.wipeUid !== undefined) {
          h.statements.push({ sql, params: p, app: bound.app, ns: bound.ns });
          // The enumeration runs only in its own transaction, keyed on the bound user as $1.
          if (bound.wipeUid === undefined || !isAccountWipeStatement(sql)) {
            h.violations.push(
              `account-wipe statement outside its transaction, or vice versa: ${sql}`
            );
          } else if (p[0] !== bound.wipeUid) {
            h.violations.push(`$1 does not match the bound account-wipe user: ${sql}`);
          }
        } else {
          h.statements.push({
            sql,
            params: p,
            app: bound.app,
            ns: bound.ns,
            ...(bound.statementTimeoutMs === undefined
              ? {}
              : { statementTimeoutMs: bound.statementTimeoutMs }),
          });
          const maintenanceShape = isReviewMaintenanceStatement(sql);
          if (maintenanceShape !== bound.maintenance) {
            h.violations.push(
              `${
                maintenanceShape ? 'maintenance statement outside' : 'scoped statement inside'
              } a maintenance transaction: ${sql}`
            );
          } else if (bound.maintenance) {
            // A purge carries the request as $1; the listing binds no app and carries none.
            if (bound.app !== '' && p[0] !== bound.app) {
              h.violations.push(`$1 does not match the bound request: ${sql}`);
            }
            if (bound.app === '' && /app_id\s*=\s*\$1/.test(sql)) {
              h.violations.push(`keyed maintenance statement with no bound request: ${sql}`);
            }
          } else if (p[0] !== bound.app || p[1] !== bound.ns) {
            h.violations.push(`$1/$2 do not match the bound context: ${sql}`);
          }
        }
        for (const v of scanStatement(sql)) h.violations.push(`${v}: ${sql}`);
      }
      return inner.query(sql, params);
    },
    release: (err) => inner.release(err),
  };
  return client;
}

// ---------------------------------------------------------------------------
// PGlite — one session, so the store must be driven sequentially.
// ---------------------------------------------------------------------------

export async function createPgliteHarness(opts: {
  rls: boolean;
  /** Apply the app-purge policy migration too (default true). */
  appPurgePolicy?: boolean;
  /** Apply the `doc.schema_major` migration too (default false). */
  schemaMajor?: boolean;
  /** Apply the unstamped-documents partial index too (needs `schemaMajor`; default false). */
  unstampedIndex?: boolean;
  /** Apply the content-level columns migration too (default false). */
  docLevels?: boolean;
  /** Apply the rater's rating-id migration too (default false). */
  docRatingId?: boolean;
  /** Apply the `doc.record_id` column and its unique index too (default true). */
  recordId?: boolean;
  /** Apply the mark-sequence migration too (default true). */
  markHead?: boolean;
  /** Apply the maintenance-run migration too (default true). */
  maintRun?: boolean;
  /** Apply the closed-keys migration too (default true). */
  docClosed?: boolean;
}): Promise<Harness> {
  const pg = new PGlite();
  await pg.exec(readFileSync(MIGRATION_UP, 'utf8'));
  if (opts.appPurgePolicy !== false) await pg.exec(readFileSync(MIGRATION_APP_PURGE_UP, 'utf8'));
  if (opts.schemaMajor) await pg.exec(readFileSync(MIGRATION_SCHEMA_MAJOR_UP, 'utf8'));
  if (opts.unstampedIndex) await pg.exec(readFileSync(MIGRATION_UNSTAMPED_IDX, 'utf8'));
  if (opts.docLevels) await pg.exec(readFileSync(MIGRATION_DOC_LEVELS_UP, 'utf8'));
  if (opts.docRatingId) await pg.exec(readFileSync(MIGRATION_DOC_RATING_ID_UP, 'utf8'));
  if (opts.recordId !== false) {
    await pg.exec(readFileSync(MIGRATION_RECORD_ID_UP, 'utf8'));
    await pg.exec(readFileSync(MIGRATION_RECORD_ID_UNIQUE, 'utf8'));
  }
  if (opts.markHead !== false) await pg.exec(readFileSync(MIGRATION_MARK_HEAD_UP, 'utf8'));
  if (opts.maintRun !== false) await pg.exec(readFileSync(MIGRATION_MAINT_RUN_UP, 'utf8'));
  if (opts.docClosed !== false) await pg.exec(readFileSync(MIGRATION_DOC_CLOSED_UP, 'utf8'));
  if (!opts.rls) {
    for (const t of APPDATA_SCHEMA_TABLES) {
      if (t === 'mark_head' && opts.markHead === false) continue;
      if (t === 'maint_run' && opts.maintRun === false) continue;
      if (t === 'doc_closed' && opts.docClosed === false) continue;
      await pg.exec(`ALTER TABLE appdata.${t} DISABLE ROW LEVEL SECURITY`);
    }
  }

  async function run(sql: string, params?: unknown[]): Promise<Row[]> {
    if (params && params.length > 0) return (await pg.query<Row>(sql, params)).rows;
    const results = await pg.exec(sql);
    return (results[results.length - 1]?.rows ?? []) as Row[];
  }

  function dbAs(role: string | null): DocStoreDb {
    return {
      async connect() {
        await pg.exec(role ? `SET ROLE ${role}` : 'RESET ROLE');
        const inner: DocStoreClient = {
          async query(sql, params) {
            const rows = await run(sql, params);
            return { rows, rowCount: rows.length };
          },
          release() {
            void pg.exec('RESET ROLE');
          },
        };
        return recording(inner, h);
      },
    };
  }

  const h: Harness = {
    label: `pglite (appdata_rw, RLS ${opts.rls ? 'on' : 'disabled'})`,
    rls: opts.rls,
    concurrent: false,
    statements: [],
    violations: [],
    db: dbAs('appdata_rw'),
    dbAs,
    async raw(sql, params) {
      await pg.exec('RESET ROLE');
      return run(sql, params);
    },
    async rawAsRole() {
      await pg.exec('SET ROLE appdata_rw');
      return {
        query: run,
        close: async () => {
          await pg.exec('RESET ROLE');
        },
      };
    },
    async close() {
      await pg.close();
    },
  };
  return h;
}

// ---------------------------------------------------------------------------
// Real Postgres — one connection per store checkout, so writers really race.
// ---------------------------------------------------------------------------

export const REAL_PG_URL = process.env.APPDATA_TEST_DATABASE_URL;

function withDatabase(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

/** Real Postgres, RLS on, store connections as `appdata_rw`. */
export async function createRealPgHarness(): Promise<Harness> {
  if (!REAL_PG_URL) throw new Error('APPDATA_TEST_DATABASE_URL is not set');
  const dbName = `appdata_t_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new Client({ connectionString: REAL_PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const dbUrl = withDatabase(REAL_PG_URL, dbName);
  const su = new Client({ connectionString: dbUrl });
  await su.connect();
  await su.query(readFileSync(MIGRATION_UP, 'utf8'));
  await su.query(readFileSync(MIGRATION_APP_PURGE_UP, 'utf8'));
  // The `doc.record_id` column and its default, as on PGlite and in every environment (the
  // record export reads it). Its unique index is built CONCURRENTLY, which a multi-statement
  // query cannot run, and no suite here needs it.
  await su.query(readFileSync(MIGRATION_RECORD_ID_UP, 'utf8'));
  // The mark sequence, as on PGlite: every mark, unmark and increment takes it.
  await su.query(readFileSync(MIGRATION_MARK_HEAD_UP, 'utf8'));
  // The maintenance-run table, as on PGlite: every mark reads its freeze.
  await su.query(readFileSync(MIGRATION_MAINT_RUN_UP, 'utf8'));
  await su.query(readFileSync(MIGRATION_DOC_CLOSED_UP, 'utf8'));
  const open = new Set<Client>();
  // Ends started by release() and not awaited there. close() waits for them before the FORCE drop:
  // a client still closing when its backend is killed gets a FATAL 57P01 with no 'error' listener,
  // which Vitest reports as an unhandled error.
  const ending = new Set<Promise<void>>();

  async function newClient(role: string | null): Promise<Client> {
    const c = new Client({ connectionString: dbUrl });
    await c.connect();
    if (role) await c.query(`SET ROLE ${role}`);
    open.add(c);
    return c;
  }

  function dbAs(role: string | null): DocStoreDb {
    return {
      async connect() {
        const c = await newClient(role);
        const inner: DocStoreClient = {
          async query(sql, params) {
            const r = await c.query(sql, params as unknown[]);
            // A multi-statement simple query returns an array of results.
            const last = Array.isArray(r) ? r[r.length - 1] : r;
            return { rows: last.rows as Row[], rowCount: last.rowCount };
          },
          release() {
            open.delete(c);
            const done = c.end().catch(() => undefined);
            ending.add(done);
            void done.then(() => ending.delete(done));
          },
        };
        return recording(inner, h);
      },
    };
  }

  const h: Harness = {
    label: 'postgres (appdata_rw, RLS on)',
    rls: true,
    concurrent: true,
    statements: [],
    violations: [],
    db: dbAs('appdata_rw'),
    dbAs,
    async raw(sql, params) {
      return (await su.query(sql, params)).rows as Row[];
    },
    async rawAsRole() {
      const c = await newClient('appdata_rw');
      return {
        query: async (sql: string, params?: unknown[]) =>
          (await c.query(sql, params)).rows as Row[],
        close: async () => {
          open.delete(c);
          await c.end();
        },
      };
    },
    async close() {
      await Promise.all([...open].map((c) => c.end().catch(() => undefined)));
      await Promise.all(ending);
      await su.end();
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    },
  };
  return h;
}

/** A promise barrier: `wait()` resolves once `n` callers are waiting, or after `timeoutMs`. */
export function barrier(n: number, timeoutMs = 10_000) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const timer = setTimeout(() => release(), timeoutMs);
  return {
    get arrived() {
      return arrived;
    },
    async wait() {
      arrived += 1;
      if (arrived >= n) {
        clearTimeout(timer);
        release();
      }
      await gate;
    },
  };
}
