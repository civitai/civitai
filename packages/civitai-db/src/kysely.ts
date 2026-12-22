import { Kysely, PostgresDialect, sql, type KyselyPlugin } from 'kysely';
import { Pool, types, type PoolConfig } from 'pg';
import { intString } from './env';
import { guardPool } from './pool-guard';

// Re-export `sql` so apps build raw fragments without a direct kysely dependency — the db layer owns it.
export { sql } from 'kysely';
export type { Generated, RawBuilder } from 'kysely';

// Kysely client builder. Standalone — imports only kysely + pg (NOT the Prisma client /
// db-helpers / env), so a Vite/SSR app can import `@civitai/db/kysely` without pulling Prisma.
//
// Return shape follows intent:
//   singleClient: true        -> { db }                 (single-DB apps, e.g. the auth hub)
//   otherwise                 -> { dbRead, dbWrite }    (the createPrismaClients analogue)
//
// Connection config is EXPLICIT (no env coupling): pass a connectionString, or pre-built pools.
// For replica routing in the main app, hand it getClient() pools at the call site:
//   createKyselyClients<DB>({ pool: getClient({ instance: 'primary' }),
//                             readPool: getClient({ instance: 'primaryRead' }) })

/** Binds a Date as a UTC `timestamp`; node-postgres would otherwise send it in the host's timezone. */
export const utc = (date: Date) => sql<Date>`${date.toISOString()}::timestamp`;

/** `date` as the UTC wall-clock text a `timestamp without time zone` column stores. */
export const toUtcTimestamp = (date: Date) => date.toISOString().replace('T', ' ').replace('Z', '');

/** Reads a `timestamp without time zone` value as the UTC instant it was written as. */
export const parseTimestampAsUtc = (val: string) => new Date(val.replace(' ', 'T') + 'Z');

// pg returns NUMERIC/INT8 as strings by default (to preserve precision); for Kysely query results we
// want JS numbers. setTypeParser mutates pg's PROCESS-GLOBAL parser registry, so we register lazily
// from inside the factory (not at module load) — a Prisma-only consumer that merely imports
// `@civitai/db` (which re-exports this module) must not have its global pg parsing flipped without
// asking. Only callers that actually build a Kysely client opt in. Idempotent.
let numericParsersRegistered = false;

function registerNumericTypeParsers() {
  if (numericParsersRegistered) return;
  types.setTypeParser(types.builtins.NUMERIC, (val) => parseFloat(val));
  types.setTypeParser(types.builtins.INT8, (val) => parseFloat(val));
  // TIMESTAMP (oid 1114) is `timestamp without time zone`, which pg's default parser reads as LOCAL
  // time. db-helpers.ts registers a UTC parser for the same oid, so the main app and any Kysely app
  // read the SAME COLUMN hours apart — which is how a scheduled sale twice appeared to start in the
  // future to one app and in the past to the other. These columns are written as UTC instants; read
  // them that way everywhere.
  // Byte-identical to db-helpers.ts's parser on purpose: two near-copies of a date transform is how
  // the two apps disagreed in the first place.
  types.setTypeParser(types.builtins.TIMESTAMP, parseTimestampAsUtc);
  numericParsersRegistered = true;
}

// pg has no built-in parser for arrays of a user-defined enum: enum types get DYNAMIC oids, so a
// `"SomeEnum"[]` column comes back as the raw Postgres literal string `{a,b}` instead of `string[]`. (Scalar
// enum columns are fine — plain text.) Prisma parses these itself; the Kysely-over-pg path does not, so
// without this an enum-array select silently yields a string where the typed result promises an array — a bug
// EXPLAIN tests can't catch. Discover every enum's array oid from the catalog and register the built-in
// text-array parser for it (enum values are plain text, so text-array parsing is exactly right).
//
// Like registerNumericTypeParsers this mutates pg's PROCESS-GLOBAL registry, so it runs once and benefits
// every node-postgres pool; Prisma (separate engine) is unaffected. It needs one catalog round-trip, so it is
// async and MUST be awaited at startup before the first enum-array select. The oids are read from `pool`'s
// database — in a multi-DB process the same oid can name a different type elsewhere, so register from the
// primary (schema) pool and only run enum-array selects against DBs that share that schema (the app's
// primary + its replicas do).
const TEXT_ARRAY_OID = 1009; // pg's fixed oid for `text[]` (_text); stable across versions
let enumArrayParsersRegistered = false;
export async function registerEnumArrayTypeParsers(pool: Pool): Promise<void> {
  if (enumArrayParsersRegistered) return;
  const { rows } = await pool.query<{ typarray: number }>(
    `SELECT typarray FROM pg_type WHERE typtype = 'e' AND typarray <> 0`
  );
  // getTypeParser's typed param is pg's builtin-oid union; TEXT_ARRAY_OID is a real oid the runtime accepts.
  const textArrayParser = types.getTypeParser(
    TEXT_ARRAY_OID as Parameters<typeof types.getTypeParser>[0]
  );
  for (const { typarray } of rows) types.setTypeParser(typarray, textArrayParser);
  enumArrayParsersRegistered = true;
}

// Force `sslmode=no-verify` on a connection string: keep SSL on, skip chain verification. node-postgres
// maps a URL's `sslmode=require` to FULL verification (unlike libpq), which rejects the cnpg pooler's
// self-signed cert — and a separate `ssl` option is overridden by the URL's sslmode. Centralized here so
// every spoke app stops re-deriving it. Mirrors the main app's db-helpers.
function forceSslNoVerify(connectionString?: string): string | undefined {
  if (!connectionString) return connectionString;
  const url = new URL(connectionString);
  url.searchParams.set('sslmode', 'no-verify');
  return url.toString();
}

/**
 * A pool size from an env value such as `DATABASE_POOL_MAX`; unset or empty leaves the factory default.
 * Throws on anything but a positive integer, so a typo fails at boot instead of silently resizing.
 */
export function poolMaxFromEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  return intString(1).parse(raw);
}

/**
 * `pool` is the PRIMARY pg pool backing `dbWrite`. Handed back because Kysely does not expose its
 * dialect's pool, and an app that builds its own re-derives the SSL and sizing config this factory owns.
 */
export type KyselyReadWrite<DB> = { dbRead: Kysely<DB>; dbWrite: Kysely<DB>; pool: Pool };

export interface CreateKyselyClientsOptions extends PoolConfig {
  /** Pre-built write pool (primary). Overrides connectionString. */
  pool?: Pool;
  /** Pre-built read pool (replica). Defaults to the write pool. */
  readPool?: Pool;
  /** Connection string for a read replica, to derive a second pool; one equal to `connectionString` shares the write pool. */
  replicaConnectionString?: string;
  /** Collapse to a single `{ db }` — no replica, or read-your-writes flows. */
  singleClient?: boolean;
  /**
   * Force `sslmode=no-verify` on the derived connection strings (SSL on, verification off) — for the
   * cnpg pooler's self-signed cert. Applies to `connectionString` and `replicaConnectionString`;
   * pre-built pools are passed through untouched (configure SSL where you build them).
   */
  sslNoVerify?: boolean;
  /** Kysely plugins installed on every client this builds (e.g. the @updatedAt auto-stamp plugin). */
  plugins?: KyselyPlugin[];
}

export function createKyselyClients<DB>(
  options: CreateKyselyClientsOptions & { singleClient: true }
): { db: Kysely<DB>; pool: Pool };
export function createKyselyClients<DB>(options?: CreateKyselyClientsOptions): KyselyReadWrite<DB>;
export function createKyselyClients<DB>(
  options: CreateKyselyClientsOptions = {}
): { db: Kysely<DB>; pool: Pool } | KyselyReadWrite<DB> {
  registerNumericTypeParsers();

  const {
    pool,
    readPool,
    replicaConnectionString,
    singleClient,
    sslNoVerify,
    plugins,
    ...poolConfig
  } = options;
  if (sslNoVerify && poolConfig.connectionString) {
    poolConfig.connectionString = forceSslNoVerify(poolConfig.connectionString);
  }
  const replicaString = sslNoVerify
    ? forceSslNoVerify(replicaConnectionString)
    : replicaConnectionString;

  // Pool sizing defaults for the connection-string path. Callers that pass only a connection string
  // otherwise inherit pg's own defaults, and one of those is actively harmful: pg leaves
  // `connectionTimeoutMillis` unset and treats that as "wait forever", so once the pool is exhausted
  // every further caller queues indefinitely and never errors — a pool problem surfaces as an
  // unbounded hang rather than a failure. A finite timeout makes it fail fast at the call site.
  //
  // These pools carry NO acquire-latency metric and NO retry: the error reaches the caller as-is,
  // and a caller that wants either has to add it (see the transient-error retry in
  // apps/notifications). `max`/`idleTimeoutMillis`/`connectionTimeoutMillis` match the sibling
  // `createPool` factory, and the timeout matches the value the monolith already runs in production.
  //
  // Caller-supplied values win — `poolConfig` is spread last, except that an explicit `max: undefined`
  // (what `poolMaxFromEnv` returns for an unset env) keeps the default rather than pg's 10.
  // ORDER-DEPENDENT: this snapshots `poolConfig.connectionString`, so the `sslNoVerify` rewrite
  // above must stay ABOVE it — otherwise the primary pool silently connects without
  // `sslmode=no-verify`. Pinned by the sslNoVerify case in kysely.pool-defaults.test.ts.
  const config: PoolConfig = {
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ...poolConfig,
    max: poolConfig.max ?? 20,
  };

  const make = (p: Pool) => new Kysely<DB>({ dialect: new PostgresDialect({ pool: p }), plugins });

  // Pre-built pools are the caller's to guard (createPool pools already are).
  const guard = (p: Pool) => guardPool(p, 'kysely');

  const primaryPool = pool ?? guard(new Pool(config));
  const primary = make(primaryPool);
  if (singleClient) return { db: primary, pool: primaryPool };

  const dbRead =
    readPool || (replicaString && replicaString !== config.connectionString)
      ? make(readPool ?? guard(new Pool({ ...config, connectionString: replicaString })))
      : primary;
  return { dbRead, dbWrite: primary, pool: primaryPool };
}
