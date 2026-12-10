import { Prisma, PrismaClient } from '@civitai/db-schema';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as FliptClient from '~/server/flipt/client';
import { getAllCollections } from '~/server/services/collection.service';
import { CollectionSort } from '~/server/common/enums';

/**
 * A cursor page of `getAllCollections` (collection.getInfinite, /api/v1/collections, the App Blocks
 * collections route) must keep its LIMIT in SQL. `Collection.createdAt` is nullable, and Prisma's
 * query engine paginates IN MEMORY whenever its `cursor` argument meets a nullable or non-unique
 * orderBy: it drops LIMIT/OFFSET and reads every row from the cursor on. A page-2 call returned
 * ~46k rows to keep a page's worth. Against a REAL Postgres, because the claim is about the SQL
 * Prisma's engine emits, which no mock reaches.
 *
 * Runs in CI on the `unit` job's throwaway Postgres (the URL that job sets for the hot-reads-2
 * parity suite); the last test fails there if that wiring is lost. Locally it skips without a URL,
 * which must point at a THROWAWAY database: the suite drops and recreates its own schema.
 */
const databaseUrl =
  process.env.COLLECTION_CURSOR_DATABASE_URL ?? process.env.KYSELY_HOT_READS_2_PARITY_DATABASE_URL;
const SCHEMA = 'collection_cursor_page';

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  isFliptSync: () => null,
}));

const withSchema = (url: string) => {
  const parsed = new URL(url);
  parsed.searchParams.set('schema', SCHEMA);
  return parsed.toString();
};

const PG_TYPES: Record<string, string> = {
  String: 'text',
  Int: 'integer',
  BigInt: 'bigint',
  Float: 'double precision',
  Decimal: 'numeric',
  Boolean: 'boolean',
  DateTime: 'timestamp(3)',
  Json: 'jsonb',
  Bytes: 'bytea',
};
const PG_DEFAULTS: Record<string, string> = {
  text: "''",
  integer: '0',
  bigint: '0',
  'double precision': '0',
  numeric: '0',
  boolean: 'false',
  'timestamp(3)': 'now()',
  jsonb: "'{}'",
  bytea: "''",
};

/** Every column Prisma reads for the model, from the generated client; enums created for real. */
function ddlFor(modelName: string) {
  const datamodel = Prisma.dmmf.datamodel;
  const model = datamodel.models.find((m) => m.name === modelName);
  if (!model) throw new Error(`no ${modelName} model in the generated client`);
  const enumNames = new Set<string>();
  const columns = model.fields
    .filter((f) => f.kind === 'scalar' || f.kind === 'enum')
    .map((f) => {
      let base: string;
      let fallback: string;
      if (f.kind === 'enum') {
        enumNames.add(f.type);
        const first = datamodel.enums.find((e) => e.name === f.type)?.values[0];
        base = `"${SCHEMA}"."${f.type}"`;
        fallback = `'${first?.dbName ?? first?.name}'`;
      } else {
        base = PG_TYPES[f.type];
        if (!base) throw new Error(`no Postgres type for ${modelName}.${f.name} (${f.type})`);
        fallback = PG_DEFAULTS[base];
      }
      const def = f.isList ? `'{}'` : fallback;
      const required = f.isRequired || f.isList ? ` NOT NULL DEFAULT ${def}` : '';
      return `"${f.dbName ?? f.name}" ${base}${f.isList ? '[]' : ''}${required}`;
    });
  const enums = [...enumNames].map((name) => {
    const values = datamodel.enums
      .find((e) => e.name === name)!
      .values.map((v) => `'${v.dbName ?? v.name}'`);
    return `CREATE TYPE "${SCHEMA}"."${name}" AS ENUM (${values.join(', ')})`;
  });
  return [
    ...enums,
    `CREATE TABLE "${SCHEMA}"."${model.dbName ?? model.name}" (${columns.join(', ')})`,
  ];
}

// ── Fixtures ────────────────────────────────────────────────────────────────────────────────
// Three NULL createdAt rows, a tie of four on T2 and of three on T1, inserted in an order that is
// neither id-ascending nor id-descending, so a missing `id` tiebreaker shows as a wrong order.
const T1 = '2031-01-01T00:00:00.000Z';
const T2 = '2031-01-02T00:00:00.000Z';
const T3 = '2031-01-03T00:00:00.000Z';
type Row = { id: number; createdAt: string | null; read?: string; type?: string; mode?: string };
const ROWS: Row[] = [
  { id: 106, createdAt: T2 },
  { id: 101, createdAt: null },
  { id: 111, createdAt: T1 },
  { id: 103, createdAt: T2 },
  { id: 107, createdAt: null },
  { id: 110, createdAt: T3 },
  { id: 102, createdAt: T1 },
  { id: 112, createdAt: T2 },
  { id: 104, createdAt: null },
  { id: 109, createdAt: T2 },
  { id: 105, createdAt: T1 },
  // Filtered out of an anonymous public listing: private, a profile folder, a playlist.
  { id: 108, createdAt: T1, read: 'Private' },
  { id: 113, createdAt: T2, mode: 'Folder' },
  { id: 114, createdAt: T3, type: 'Music' },
];

/**
 * The listing's order, pinned literally: NULLs first (Postgres DESC), then newest first, ties by
 * id descending. Not derived from the implementation.
 */
const EXPECTED = [107, 104, 101, 110, 112, 109, 106, 103, 111, 105, 102];

/** A client that reports every SQL statement it sends. */
const loggingClient = (url: string) =>
  new PrismaClient({ datasourceUrl: url, log: [{ emit: 'event', level: 'query' }] });

describe.skipIf(!databaseUrl)('getAllCollections cursor pages', () => {
  let admin: ReturnType<typeof loggingClient>;
  const queries: string[] = [];

  beforeAll(async () => {
    admin = loggingClient(withSchema(databaseUrl as string));
    admin.$on('query', (e) => {
      queries.push(e.query);
    });
    await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${SCHEMA}"`);
    for (const statement of ddlFor('Collection')) await admin.$executeRawUnsafe(statement);
    for (const row of ROWS)
      await admin.$executeRawUnsafe(
        `INSERT INTO "${SCHEMA}"."Collection" (id, "userId", name, read, type, mode, "createdAt")
         VALUES ($1, 1, $2, $3::"${SCHEMA}"."CollectionReadConfiguration",
                 $4::"${SCHEMA}"."CollectionType", $5::"${SCHEMA}"."CollectionMode",
                 $6::timestamp(3))`,
        row.id,
        `c${row.id}`,
        row.read ?? 'Public',
        row.type ?? 'Image',
        row.mode ?? null,
        row.createdAt
      );

    dbMock.dbRead.collection.findMany.mockImplementation(((args: never) =>
      admin.collection.findMany(args)) as never);
    dbMock.dbRead.collection.findUnique.mockImplementation(((args: never) =>
      admin.collection.findUnique(args)) as never);
  });

  beforeEach(() => {
    queries.length = 0;
  });

  afterAll(async () => {
    await admin?.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await admin?.$disconnect();
  });

  const page = (limit: number, cursor?: number) =>
    getAllCollections({
      input: { limit, cursor, sort: CollectionSort.Newest },
      user: undefined,
      select: { id: true },
    });

  /** The listing read(s) Prisma sent for the last call: the anchor lookup has no ORDER BY. */
  const listingSql = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return queries.filter((q) => q.includes('"Collection"') && q.includes('ORDER BY'));
  };

  /** Walk every page the way collection.getInfinite does: fetch limit + 1, the extra is next. */
  const walk = async (limit: number) => {
    const ids: number[] = [];
    let cursor: number | undefined;
    for (let i = 0; i < 50; i++) {
      const rows = await page(limit + 1, cursor);
      cursor = rows.length > limit ? rows.pop()?.id : undefined;
      ids.push(...rows.map((r) => r.id));
      if (cursor === undefined) return ids;
    }
    throw new Error('pagination did not terminate');
  };

  it('keeps LIMIT in the SQL of a cursor page (a dated anchor and a NULL-createdAt anchor)', async () => {
    for (const cursor of [112, 101]) {
      queries.length = 0;
      await page(3, cursor);
      const sql = await listingSql();
      // Positive control: the capture sees the listing read at all, so the LIMIT check below
      // is not vacuously true over an empty list.
      expect(sql).toHaveLength(1);
      expect(sql[0]).toMatch(/\bLIMIT\b/);
    }
  });

  it('orders by createdAt then the unique id', async () => {
    await page(3);
    const [sql] = await listingSql();
    expect(sql).toMatch(/ORDER BY .*"createdAt" DESC, .*"id" DESC/);
  });

  it('returns a cursor page starting at the cursor row (inclusive), page-sized', async () => {
    // Literal pins across both anchor kinds: mid-tie on T2, the last NULL row, and the T3 row.
    expect((await page(3, 109)).map((r) => r.id)).toEqual([109, 106, 103]);
    expect((await page(3, 101)).map((r) => r.id)).toEqual([101, 110, 112]);
    expect((await page(2, 104)).map((r) => r.id)).toEqual([104, 101]);
    expect((await page(4, 110)).map((r) => r.id)).toEqual([110, 112, 109, 106]);
  });

  it('walks every visible collection exactly once, in order, at several page sizes', async () => {
    for (const limit of [1, 2, 3, 5, 20]) expect(await walk(limit)).toEqual(EXPECTED);
  });

  it('resumes from the position of a cursor row the listing filters exclude', async () => {
    // 113 is a T2 profile folder: its position is after 112 within the T2 tie.
    expect((await page(3, 113)).map((r) => r.id)).toEqual([112, 109, 106]);
    // 114 is a T3 playlist: everything from T3 down with a lower id.
    expect((await page(2, 114)).map((r) => r.id)).toEqual([110, 112]);
  });

  it('returns an empty page for a cursor id that matches no collection', async () => {
    expect(await page(3, 999)).toEqual([]);
  });
});

it.runIf(process.env.GITHUB_ACTIONS === 'true')('runs in CI: the database is wired', () => {
  expect(databaseUrl).toBeTruthy();
});
