/**
 * The feed-go port of `tag.getVotableTags` (apps/feed-go, DESIGN.md §31) is held to the fixtures in
 * apps/feed-go/testdata/golden/votable-tags: the statements the handler sends (the image's visibility,
 * the image-tags lookup for a cache miss, the viewer's votes), the cache entries and blocked-by list it
 * reads, and the answer it gives (or the NOT_FOUND it throws) for a signed-in session that is not a
 * moderator. Those fixtures are written by gen-votable-tags.mjs from TRANSCRIPTIONS of this service;
 * this test runs the real getVotableTagsHandler (the router's input schema, getVotableTags,
 * assertImageVisibleToViewer, amIBlockedByUser, imageTagsCache and the two Kysely reads) over the same
 * entries and rows at the same instant, so a transcription that drifts from the code fails here, and
 * feed-go's own golden test (internal/server/votabletags_golden_test.go) holds the port to the same
 * fixtures.
 *
 * What is faked: the process boundaries only. The database (every Kysely statement, eager and lazy,
 * answered from the fixture's rows after its text and arguments are checked) and the cache cluster
 * (the shared mock: the fixture's image-tags entry answers the packed MGET, its blocked-by field the
 * packed HGET; anything else is absent). The clock is the fixture's instant. Each fixture names its own
 * image, so imageTagsCache's per-pod L1 never answers one fixture from another.
 */
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as KyselyDb from '~/server/db/kyselyDb';

type Statement = {
  name: string;
  sql: string;
  args: unknown[];
  columns: string[];
  rows: unknown[][];
};
type Fixture = {
  name: string;
  now: string;
  viewer: { id: number };
  music: boolean;
  request: { input: string };
  redis: {
    packed: Record<string, { value: unknown }>;
    hiddenPrefs: { key: string; fields: Record<string, string> };
  };
  blockedBy: number[] | null;
  statements: Statement[];
  expect: { error?: string; superjsonBody?: string; devalueBody?: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/votable-tags');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  used: [] as string[],
  failures: [] as string[],
}));

/** Answers a Kysely statement from the fixture, after checking its text and arguments. */
const answer = vi.hoisted(() => async (strings: readonly string[], ...values: unknown[]) => {
  const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
  const st = state.fixture.statements.find((s) => s.sql === sql);
  if (!st) {
    state.failures.push(`a statement the fixture does not hold:\n${sql}`);
    return [];
  }
  state.used.push(st.name);
  if (JSON.stringify(values) !== JSON.stringify(st.args))
    state.failures.push(
      `${st.name} args ${JSON.stringify(values)}, fixture ${JSON.stringify(st.args)}`
    );
  // As @civitai/db/kysely hands rows back: the timestamp a Date, numbers as numbers.
  return st.rows.map((row) =>
    Object.fromEntries(
      st.columns.map((c, i) => [
        c,
        c === 'lastUpvote' && typeof row[i] === 'string' ? new Date(row[i] as string) : row[i],
      ])
    )
  );
});

vi.mock('~/server/db/kyselyDb', async (importOriginal) => {
  const { fakeKysely } = await import('~/test-utils/kysely-raw-fake');
  const db = fakeKysely(answer);
  return { ...(await importOriginal<typeof KyselyDb>()), kyselyRead: db, kyselyWrite: db };
});
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(answer, answer)
);

const { getVotableTagsHandler } = await import('~/server/controllers/tag.controller');
const { getVotableTagsSchema } = await import('~/server/schema/tag.schema');

/** A fixture value with its `{ "$date": iso }` markers made Dates, as msgpackr unpacks them. */
const revive = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '$date') return new Date((v as { $date: string }).$date);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
  }
  return v;
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.used = [];
  state.failures = [];
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.fixture.redis.packed[key];
      return entry ? revive(entry.value) : null;
    })
  );
  redisMock.redis.packed.hGet.mockImplementation(async (hashKey: string, field: string) => {
    if (hashKey !== state.fixture.redis.hiddenPrefs.key || field !== 'blocked-by-users-2')
      return null;
    if (!state.fixture.blockedBy) {
      state.failures.push('the blocked-by list was read, but the fixture holds none');
      return null;
    }
    return state.fixture.blockedBy.map((id) => ({ id, username: `user${id}` }));
  });
});

describe('feed-go votable-tags golden: the handler over each fixture', () => {
  it('finds the fixtures: answers, lookups, cache entries and NOT_FOUNDs', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(7);
    const names = fixtures.flatMap((f) => f.statements.map((s) => s.name));
    expect(names.filter((n) => n === 'lookup').length).toBeGreaterThanOrEqual(2);
    expect(
      fixtures.filter((f) => Object.keys(f.redis.packed).length).length
    ).toBeGreaterThanOrEqual(4);
    expect(fixtures.filter((f) => f.expect.error).length).toBeGreaterThanOrEqual(2);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statements and answer`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(fixture.now));
      const input = getVotableTagsSchema.parse(JSON.parse(fixture.request.input).json);
      const ctx = {
        user: { id: fixture.viewer.id, isModerator: false },
        features: { music: fixture.music },
      };
      const run = getVotableTagsHandler({ input, ctx: ctx as never });
      if (fixture.expect.error) {
        await expect(run).rejects.toMatchObject({ code: fixture.expect.error });
      } else {
        const result = await run;
        expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
          fixture.expect.superjsonBody
        );
        expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
          fixture.expect.devalueBody
        );
      }
      expect(state.failures).toEqual([]);
      expect(state.used).toEqual(fixture.statements.map((s) => s.name));
    });
  }
});
