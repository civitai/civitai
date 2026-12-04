import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * The feed-go port of `placement.getRemixGalleryVisibility` (apps/feed-go, DESIGN.md §25) is held to the
 * fixtures in apps/feed-go/testdata/golden/remix-visibility: the statements the service sends, on which
 * pool, and the answer it gives for the rows each fixture's primary and replica hold. Those fixtures are
 * written by gen-remix-visibility.mjs from TRANSCRIPTIONS of this service; this test runs the real service
 * over the same rows, so a transcription that drifts from the code fails here, and feed-go's own golden
 * test (internal/server/remixvisibility_golden_test.go) holds the port to the same fixtures.
 *
 * What is faked: the process boundaries only. Both Kysely pools (each statement answered from the
 * fixture's rows, after its text, its arguments and its pool are checked), and the cache cluster (the
 * shared mock): the hosts cache's entry is the fixture's (a host with none is a miss, which runs the real
 * lookup statement).
 */

type Statement = {
  name: string;
  pool: 'primary' | 'replica';
  sql: string;
  args: unknown[];
  rows: Record<string, unknown>[];
};
type Fixture = {
  name: string;
  request: { host: string; input: string; viewerId: number | null };
  redis: { hosts: Record<string, { value: { hostId: number; notFound?: boolean } }> };
  expect: {
    level: number;
    domainLevels: number;
    statements: Statement[];
    superjsonBody: string;
    devalueBody: string;
  };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/remix-visibility');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

/** feed-go's normalisation (remixgallery.NormalizeSQL): `--` comments dropped, then all whitespace. */
const normalize = (sql: string) =>
  sql
    .split('\n')
    .map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
    .join('')
    .replace(/[ \t\r]/g, '');

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  used: {} as Record<string, number>,
  failures: [] as string[],
}));

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

const { getRemixGalleryVisibility } = await import('~/server/services/remix-gallery.service');

const answer =
  (pool: Statement['pool']) =>
  async (strings: readonly string[], ...values: unknown[]) => {
    const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
    const st = state.fixture.expect.statements.find(
      (s) =>
        normalize(s.sql) === normalize(sql) && JSON.stringify(s.args) === JSON.stringify(values)
    );
    if (!st) {
      state.failures.push(
        `a statement the fixture does not hold (${pool}):\n${sql}\n${JSON.stringify(values)}`
      );
      return [];
    }
    state.used[st.name] = (state.used[st.name] ?? 0) + 1;
    if (st.pool !== pool) state.failures.push(`${st.name} sent to the ${pool}, fixture ${st.pool}`);
    return st.rows;
  };

beforeEach(() => {
  state.used = {};
  state.failures = [];
  // The hosts cache's createCachedObject reads its entries with one packed MGET; `cachedAt` is now, so
  // no entry reads as stale.
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.fixture.redis.hosts[key];
      return entry ? { ...entry.value, cachedAt: new Date() } : null;
    })
  );
  kysely.read.mockReset().mockImplementation(answer('replica'));
  kysely.write.mockReset().mockImplementation(answer('primary'));
});

describe('feed-go remix-gallery visibility golden: the service over each fixture', () => {
  it('finds the fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(4);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statements and answer`, async () => {
      state.fixture = fixture;
      const input = JSON.parse(fixture.request.input).json as { imageId: number };
      const result = await getRemixGalleryVisibility({
        hostImageId: input.imageId,
        browsingLevel: fixture.expect.level,
        domainLevels: fixture.expect.domainLevels,
        viewerId: fixture.request.viewerId ?? undefined,
      });
      expect(state.failures).toEqual([]);
      expect(state.used).toEqual(
        Object.fromEntries(fixture.expect.statements.map((s) => [s.name, 1]))
      );
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});
