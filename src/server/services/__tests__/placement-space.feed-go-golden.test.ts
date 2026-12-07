import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import '~/__tests__/mocks/redis.mock';

/**
 * The feed-go port of `placement.getSpace` (apps/feed-go, DESIGN.md §32) is held to the fixtures in
 * apps/feed-go/testdata/golden/placement-space: the statements the procedure sends, on which pool, and
 * the answer it gives for the rows each fixture's primary and replica hold, with
 * `placement-space-read-cache` off. Those fixtures are written by gen-placement-space.mjs from
 * TRANSCRIPTIONS of the router and resolvePlacementSpaceFor; this test runs the real procedure over the
 * same rows, so a transcription that drifts from the code fails here, and feed-go's own golden tests
 * (internal/server/placementspace_golden_test.go, internal/placementspace/golden_test.go) hold the port
 * to the same fixtures.
 *
 * What is faked: the process boundaries only. Both Kysely pools (each statement answered from the
 * fixture's rows, after its text, its arguments and its pool are checked) and the read-cache flag (off,
 * as Flipt answers an unknown key: `isFliptSync` null).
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
  request: { input: string; viewerId: number | null };
  expect: { statements: Statement[]; superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/placement-space');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  used: {} as Record<string, number>,
  failures: [] as string[],
  flagReads: [] as string[],
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  // Literal key, not the enum: a renamed flag must fail here, not follow along.
  isFliptSync: (key: string) => {
    state.flagReads.push(key);
    return null;
  },
}));

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

const { placementCaller } = await import('~/server/routers/__tests__/placement.router.test-utils');

/** feed-go's normalisation (remixgallery.NormalizeSQL): `--` comments dropped, then all whitespace. */
const normalize = (sql: string) =>
  sql
    .split('\n')
    .map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
    .join('')
    .replace(/[ \t\r]/g, '');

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
  state.flagReads = [];
  kysely.read.mockReset().mockImplementation(answer('replica'));
  kysely.write.mockReset().mockImplementation(answer('primary'));
});

describe('feed-go placement-space golden: the procedure over each fixture', () => {
  it('finds the fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(4);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statements and answer`, async () => {
      state.fixture = fixture;
      const input = JSON.parse(fixture.request.input).json;
      // The procedure reads no viewer for a sticker space: any caller gets this answer.
      const result = await placementCaller().getSpace({ ...input });
      expect(state.failures).toEqual([]);
      expect(state.flagReads).toContain('placement-space-read-cache');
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
