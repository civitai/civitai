/**
 * feed-go's port of `commentv3.getSection` (apps/feed-go/internal/server/commentv3.go, DESIGN.md §24)
 * is held to apps/feed-go/testdata/golden/comment-section-route/cases.json, written by
 * apps/feed-go/testdata/golden/gen-comment-section-route.mjs from the REAL getCommentSectionHandler.
 * This test runs the handler again, here, over each case: a change to the section's visibility, the
 * excluded authors, the read service, the authors' pictures and cosmetics or the answer's shape fails
 * here first, and the golden is regenerated from Node (never from Go).
 *
 * What is faked: the process boundaries only. The CommentV3 reads run on PGlite over the
 * comment-section seed; the image visibility read (loadKyselyDb) answers with the case's recorded rows
 * after its text and arguments are checked; Prisma (the model, image, post and article reads) answers
 * from the case's recorded calls, matched by their arguments (a post's `where` is getPostCommentsVisibility,
 * so a change to the post rule fails here; its clock, `new Date()`, is recorded as `"<now>"`); the cache
 * cluster (the shared redis mock) holds the case's entries, the same ones
 * feed-go reads: the viewer's hidden-preferences hash and the user caches. Masking reads the block lists
 * from the cache cluster (empty rows: the shipped lists).
 */
import { PGlite } from '@electric-sql/pglite';
import { ltree } from '@electric-sql/pglite/contrib/ltree';
import * as devalue from 'devalue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as KyselyDb from '~/server/db/kyselyDb';
import { goldenSeed } from '~/server/services/commentv3/__tests__/feed-go-section-golden';

vi.setConfig({ hookTimeout: 120_000, testTimeout: 60_000 });

type Query = { statement: number; parameters: unknown[]; columns: string[]; rows: unknown[][] };
type GoldenCase = {
  name: string;
  input: string;
  viewer: { id: number };
  music: boolean;
  prefs: { hidden: number[]; blockedBy: number[]; blocked: number[] };
  error?: string;
  queries: Query[];
  prisma: { call: string; args: unknown; result: Record<string, unknown> | null }[];
  redis: {
    packed: Record<string, { value: unknown }>;
    hiddenPrefs: { key: string };
  };
  superjsonBody?: string;
  devalueBody?: string;
};
type GoldenFile = { statements: string[]; cases: GoldenCase[] };

const golden: GoldenFile = JSON.parse(
  readFileSync(
    join(process.cwd(), 'apps/feed-go/testdata/golden/comment-section-route/cases.json'),
    'utf8'
  )
);

const state = vi.hoisted(() => ({
  pg: null as unknown as PGlite,
  current: null as unknown as GoldenCase,
  sent: [] as { sql: string; parameters: unknown[] }[],
  failures: [] as string[],
}));

/** The CommentV3 reads: a Kysely over the test's PGlite, every statement recorded. */
vi.mock('~/server/db/kyselyDb', async (importOriginal) => {
  const { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = await import(
    'kysely'
  );
  const connection = {
    async executeQuery(compiled: { sql: string; parameters: readonly unknown[] }) {
      state.sent.push({ sql: compiled.sql, parameters: [...compiled.parameters] });
      const result = await state.pg.query(compiled.sql, [...compiled.parameters]);
      return { rows: result.rows as never[] };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not used');
    },
  };
  const noop = async () => undefined;
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: noop,
        acquireConnection: async () => connection,
        beginTransaction: noop,
        commitTransaction: noop,
        rollbackTransaction: noop,
        releaseConnection: noop,
        destroy: noop,
      }),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { ...(await importOriginal<typeof KyselyDb>()), kyselyV3Read: db, kyselyRead: db };
});

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

const { getCommentSectionHandler } = await import('~/server/controllers/commentv3.controller');

/** A fixture value as Node holds it: `{ $date }` a Date, `cachedAt` now (no entry is stale). */
function revive(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '$date') return new Date((v as { $date: string }).$date);
    const out: Record<string, unknown> = {};
    for (const k of keys)
      out[k] = k === 'cachedAt' ? new Date() : revive((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

/** A call's arguments as the generator records them: a Date within a minute of the clock is `"<now>"`. */
function recordedArgs(v: unknown): unknown {
  if (v instanceof Date) return Math.abs(v.getTime() - Date.now()) <= 60_000 ? '<now>' : v;
  if (Array.isArray(v)) return v.map(recordedArgs);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, recordedArgs(x)]));
  return v;
}

const HIDDEN_FIELDS: Record<string, 'hidden' | 'blockedBy' | 'blocked'> = {
  'hidden-users-5': 'hidden',
  'blocked-by-users-2': 'blockedBy',
  'blocked-users-2': 'blocked',
};

beforeAll(async () => {
  state.pg = new PGlite({ extensions: { ltree } });
  await state.pg.exec(goldenSeed());
});
afterAll(async () => {
  await state.pg.close();
});

beforeEach(() => {
  state.sent = [];
  state.failures = [];
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.current.redis.packed[key];
      return entry ? revive(entry.value) : null;
    })
  );
  redisMock.redis.packed.hGet.mockImplementation(async (hashKey: string, field: string) => {
    const list = HIDDEN_FIELDS[field];
    if (!list || hashKey !== state.current.redis.hiddenPrefs.key) return null;
    return state.current.prefs[list].map((id) => ({ id, username: `user${id}` }));
  });
  // The block lists masking reads: empty rows, so the shipped lists.
  redisMock.redis.get.mockImplementation(async (key: string) => {
    if (key.endsWith(':ProfanityWord')) return JSON.stringify({ type: 'ProfanityWord', data: [] });
    if (key.endsWith(':ProfanityBenignWord'))
      return JSON.stringify({ type: 'ProfanityBenignWord', data: [] });
    return null;
  });
  const prisma = (call: string) => async (args: { select: Record<string, boolean> }) => {
    const recorded = state.current.prisma.find(
      (p) => p.call === call && JSON.stringify(p.args) === JSON.stringify(recordedArgs(args))
    );
    if (!recorded) {
      state.failures.push(`${call} ${JSON.stringify(args)}: not a read the golden recorded`);
      return null;
    }
    return recorded.result;
  };
  dbMock.dbRead.model.findUnique.mockImplementation(prisma('model.findUnique'));
  dbMock.dbRead.image.findUnique.mockImplementation(prisma('image.findUnique'));
  dbMock.dbRead.post.findFirst.mockImplementation(prisma('post.findFirst'));
  dbMock.dbRead.post.findUnique.mockImplementation(prisma('post.findUnique'));
  dbMock.dbRead.article.findUnique.mockImplementation(prisma('article.findUnique'));
  kysely.read
    .mockReset()
    .mockImplementation(async (strings: readonly string[], ...values: unknown[]) => {
      const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
      state.sent.push({ sql, parameters: values });
      const recorded = state.current.queries.find(
        (q) =>
          golden.statements[q.statement] === sql &&
          JSON.stringify(q.parameters) === JSON.stringify(values)
      );
      if (!recorded) {
        state.failures.push(`an image read the golden does not hold:\n${sql}`);
        return [];
      }
      return recorded.rows.map((row) =>
        Object.fromEntries(recorded.columns.map((c, i) => [c, row[i]]))
      );
    });
});

/** Each statement as text and parameters, in a stable order (concurrent reads may interleave). */
const statementsOf = (list: { sql: string; parameters: unknown[] }[]) =>
  list.map((s) => JSON.stringify([s.sql, s.parameters])).sort();

describe('feed-go comment-section route golden: the real handler over each case', () => {
  it('records the cases the port must answer', () => {
    const served = golden.cases.filter((c) => !c.error);
    expect(served.length).toBeGreaterThanOrEqual(7);
    expect(golden.cases.filter((c) => c.error === 'NOT_FOUND').length).toBeGreaterThanOrEqual(5);
    expect(served.some((c) => !c.music)).toBe(true);
    expect(served.some((c) => c.superjsonBody?.includes('maskedContent'))).toBe(true);
    // Post and article sections, served and refused; every post read is the real rule's answer.
    const of = (type: string) =>
      golden.cases.filter((c) => c.input.includes(`"entityType":"${type}"`));
    for (const type of ['post', 'article']) {
      expect(of(type).filter((c) => !c.error).length).toBeGreaterThanOrEqual(5);
      expect(of(type).filter((c) => c.error === 'NOT_FOUND').length).toBeGreaterThanOrEqual(5);
    }
    expect(of('post').every((c) => c.prisma.some((p) => p.call === 'post.findFirst'))).toBe(true);
  });

  it.each(golden.cases.map((c) => [c.name, c] as const))(
    '%s: the same statements and answer',
    async (_name, c) => {
      state.current = c;
      const json = JSON.parse(c.input).json as Record<string, unknown>;
      const input = {
        entityType: json.entityType,
        entityId: json.entityId,
        sort: json.sort ?? 'Oldest',
        ...(json.cursor !== undefined && { cursor: json.cursor }),
        ...(json.hidden !== undefined && { hidden: json.hidden }),
      };
      const ctx = {
        user: { id: c.viewer.id, username: `user${c.viewer.id}`, isModerator: false },
        features: { music: c.music },
      };
      let value: Awaited<ReturnType<typeof getCommentSectionHandler>> | undefined;
      let error: string | undefined;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        value = await getCommentSectionHandler({ ctx: ctx as any, input: input as any });
      } catch (e) {
        error = (e as { code?: string }).code ?? (e as Error).message;
      }
      expect(state.failures).toEqual([]);
      expect(error).toBe(c.error);
      expect(statementsOf(state.sent)).toEqual(
        statementsOf(
          c.queries.map((q) => ({ sql: golden.statements[q.statement], parameters: q.parameters }))
        )
      );
      if (!value) return;
      expect(JSON.stringify({ result: { data: superjson.serialize(value) } })).toBe(
        c.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(value) } })).toBe(c.devalueBody);
    }
  );
});
