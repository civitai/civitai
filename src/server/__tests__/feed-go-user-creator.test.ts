/**
 * feed-go's port of `user.getCreator` (apps/feed-go/internal/server/usercreator.go, DESIGN.md §26)
 * answers the id lookup from the creator-card cache entry (`packed:caches:user-creator:<id>`), and is
 * held to apps/feed-go/testdata/golden/user-creator/cases.json, written by
 * apps/feed-go/testdata/golden/gen-user-creator.mjs from the REAL getUserCreatorHandler. This test
 * runs the handler again, here, through the REAL createCachedObject (the generator transcribes its
 * fetch), over each case:
 *   - the fill: on an empty cache, the creator read sends the recorded statements and the cache is
 *     written with the recorded record (so a change to the read, its mapping or the cached shape
 *     fails here first);
 *   - the hit: on the recorded entry's bytes (msgpackr-unpacked, as the cache cluster's packed read
 *     does), the handler answers the recorded superjson and devalue bodies, which feed-go must write.
 * The golden is regenerated from Node (never from Go).
 *
 * What is faked: the process boundaries only. The creator read (loadKyselyDb's kyselyRead) answers
 * with the case's recorded rows after its text and parameters are checked; the cache cluster (the
 * shared redis mock) holds the case's entry.
 */
import * as devalue from 'devalue';
import { pack, unpack } from 'msgpackr';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getUserByUsernameSchema } from '~/server/schema/user.schema';

type Query = { statement: number; parameters: unknown[]; rows: Record<string, unknown>[] };
type GoldenCase = {
  name: string;
  input: string;
  /** null: a signed-out page prefetch (no session). */
  viewer: { id: number; isModerator: boolean } | null;
  fill: {
    queries: Query[];
    cacheReads: string[];
    written: Record<string, unknown> | null;
    /** The written entry's bytes (base64), `cachedAt` the file's `cachedAt`: feed-go writes these. */
    packed: string | null;
    error?: string;
  };
  entry: { key: string; value: Record<string, unknown>; packed: string } | null;
  hit: { queries: Query[]; cacheReads: string[] };
  error?: string;
  superjsonBody?: string;
  devalueBody?: string;
};
type GoldenFile = {
  /** The options the real createUserCreatorCache passes. */
  cache: { key: string; ttl: number; staleWhileRevalidate: boolean; cacheNotFound: boolean };
  cachedAt: string;
  statements: string[];
  cases: GoldenCase[];
};

const golden: GoldenFile = JSON.parse(
  readFileSync(join(process.cwd(), 'apps/feed-go/testdata/golden/user-creator/cases.json'), 'utf8')
);

/** A fixture value as Node holds it: `{ $date }` a Date, `{ $undefined }` undefined. */
function revive(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '$date') return new Date((v as { $date: string }).$date);
    if (keys.length === 1 && keys[0] === '$undefined') return undefined;
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = revive((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

const state = vi.hoisted(() => ({
  current: null as unknown as GoldenCase,
  queries: [] as Query[],
  store: {} as Record<string, Buffer>,
  sent: [] as { sql: string; parameters: unknown[] }[],
}));

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

const { getUserCreatorHandler } = await import('~/server/controllers/user.controller');

beforeEach(() => {
  state.sent = [];
  state.store = {};
  redisMock.redis.packed.mGet
    .mockReset()
    .mockImplementation(async (keys: string[]) =>
      keys.map((key) => (state.store[key] ? unpack(state.store[key]) : null))
    );
  redisMock.redis.packed.set.mockReset().mockImplementation(async (key: string, value: unknown) => {
    state.store[key] = Buffer.from(pack(value));
    return 'OK';
  });
  kysely.read
    .mockReset()
    .mockImplementation(async (strings: readonly string[], ...values: unknown[]) => {
      const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
      state.sent.push({ sql, parameters: values });
      const recorded = state.queries.find(
        (q) =>
          golden.statements[q.statement] === sql &&
          JSON.stringify(q.parameters) === JSON.stringify(values)
      );
      if (!recorded) throw new Error(`a creator read the golden does not hold:\n${sql}`);
      return recorded.rows.map((row) => revive(row));
    });
});

const statementsOf = (list: { sql: string; parameters: unknown[] }[]) =>
  list.map((s) => JSON.stringify([s.sql, s.parameters]));
const recordedOf = (queries: Query[]) =>
  queries.map((q) => JSON.stringify([golden.statements[q.statement], q.parameters]));

async function answer(c: GoldenCase) {
  const json = JSON.parse(c.input).json;
  const ctx = c.viewer
    ? {
        user: {
          id: c.viewer.id,
          username: `user${c.viewer.id}`,
          isModerator: c.viewer.isModerator,
        },
      }
    : {};
  try {
    return {
      value: await getUserCreatorHandler({
        ctx: ctx as unknown as Parameters<typeof getUserCreatorHandler>[0]['ctx'],
        input: getUserByUsernameSchema.parse(json),
      }),
    };
  } catch (e) {
    return { error: (e as { code?: string }).code ?? (e as Error).message };
  }
}

/** A record without its `cachedAt` (the stamp is the time of the write). */
function withoutCachedAt(v: unknown) {
  const { cachedAt: _cachedAt, ...rest } = v as Record<string, unknown>;
  return rest;
}

describe('feed-go user-creator golden: the real handler over each case', () => {
  it('records the cache options feed-go writes the entry with', async () => {
    const { USER_CREATOR_CACHE_TTL, USER_CREATOR_BUST_WINDOW_S } = await import(
      '~/server/services/user-creator.service'
    );
    expect(golden.cache).toMatchObject({
      key: 'packed:caches:user-creator',
      ttl: USER_CREATOR_CACHE_TTL,
      debounceTime: USER_CREATOR_BUST_WINDOW_S,
      staleWhileRevalidate: false,
      cacheNotFound: false,
    });
  });

  it('records the cases the port must answer', () => {
    const served = golden.cases.filter((c) => c.entry && !c.error && !c.viewer?.isModerator);
    expect(served.length).toBeGreaterThanOrEqual(5);
    // A signed-out page prefetch (the SSR serve endpoint's, DESIGN.md §26.5) is among them.
    expect(served.some((c) => c.viewer === null)).toBe(true);
    expect(golden.cases.some((c) => c.superjsonBody === '{"result":{"data":{"json":null}}}')).toBe(
      true
    );
    // The masked fields are set in the entry the cases serve, so the mask is exercised.
    expect(served.some((c) => c.entry?.value.excludeFromLeaderboards === true)).toBe(true);
    expect(served.some((c) => c.entry?.value.excludeFromEventPoints === true)).toBe(true);
  });

  it.each(golden.cases.map((c) => [c.name, c] as const))(
    '%s: the fill sends the recorded statements and writes the recorded entry',
    async (_name, c) => {
      state.current = c;
      state.queries = c.fill.queries;
      const { error } = await answer(c);
      expect(error).toBe(c.fill.error);
      expect(statementsOf(state.sent)).toEqual(recordedOf(c.fill.queries));
      const keys = Object.keys(state.store);
      if (!c.fill.written) {
        expect(keys).toEqual([]);
        expect(c.fill.packed).toBeNull();
        return;
      }
      expect(keys).toEqual([c.entry?.key]);
      const stored = unpack(state.store[keys[0]]) as Record<string, unknown>;
      expect(stored.cachedAt).toBeInstanceOf(Date);
      expect(withoutCachedAt(stored)).toEqual(withoutCachedAt(revive(c.fill.written)));
      // The order the entry's keys are written in is the order the answer's are.
      expect(Object.keys(stored)).toEqual(Object.keys(c.fill.written));
      // The bytes feed-go's write-back is held to are the real builder's, at the file's clock.
      expect(
        Buffer.from(pack({ ...stored, cachedAt: new Date(golden.cachedAt) })).toString('base64')
      ).toBe(c.fill.packed);
      // The builder's write for this cache: a plain SET with the cache's ttl (no stale tail).
      expect(redisMock.redis.packed.set).toHaveBeenCalledWith(
        c.entry?.key,
        expect.anything(),
        { EX: 60 },
        expect.objectContaining({ compress: false })
      );
    }
  );

  it.each(golden.cases.map((c) => [c.name, c] as const))(
    '%s: on the recorded entry, the same answer',
    async (_name, c) => {
      state.current = c;
      state.queries = c.hit.queries;
      if (c.entry) state.store[c.entry.key] = Buffer.from(c.entry.packed, 'base64');
      const { value, error } = await answer(c);
      expect(error).toBe(c.error);
      expect(statementsOf(state.sent)).toEqual(recordedOf(c.hit.queries));
      if (c.entry && !c.hit.queries.length)
        expect(redisMock.redis.packed.set).not.toHaveBeenCalled();
      // A creator not found (deleted, or no such name): NOT_FOUND, no body.
      if (c.error) {
        expect(c.superjsonBody).toBeUndefined();
        return;
      }
      expect(JSON.stringify({ result: { data: superjson.serialize(value) } })).toBe(
        c.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(value) } })).toBe(c.devalueBody);
    }
  );
});
