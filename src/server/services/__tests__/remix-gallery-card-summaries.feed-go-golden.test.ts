import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * The feed-go port of `placement.getRemixGalleryCardSummaries` (apps/feed-go, DESIGN.md §22) is held to
 * the fixtures in apps/feed-go/testdata/golden/remix-gallery: the statements the service sends and the
 * answer it gives for the rows each fixture's replica holds. Those fixtures are written by
 * gen-remix-gallery.mjs from TRANSCRIPTIONS of this service; this test runs the real service over the
 * same rows, so a transcription that drifts from the code fails here, and feed-go's own golden test
 * (internal/server/remixgallery_golden_test.go) holds the port to the same fixtures.
 *
 * What is faked: the process boundaries only. The replica (each statement answered from the fixture's
 * rows, after its text and arguments are checked), and the cache cluster (the shared mock): the hosts
 * cache's entries are the fixture's (a host with none is a miss, which runs the real lookup statement),
 * and the viewer's hidden-preferences hash fields are the fixture's lists. The hosts cache and the
 * hidden-preferences reads are the real code.
 */

type Statement = { name: string; sql: string; args: unknown[]; rows: Record<string, unknown>[] };
type Fixture = {
  name: string;
  request: { host: string; input: string; viewerId: number | null };
  storylines: 'everyone' | 'none';
  redis: {
    hosts: Record<string, { value: { hostId: number; notFound?: boolean } }>;
    hiddenPrefs: {
      key: string;
      lists: { hidden: number[]; blockedBy: number[]; blocked: number[] };
    } | null;
  };
  expect: { level: number; statements: Statement[]; superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/remix-gallery');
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

const { getRemixGalleryCardSummaries } = await import('~/server/services/remix-gallery.service');

/** A fixture cache entry, its `cachedAt` now so no entry reads as stale. */
const revive = (value: Record<string, unknown>) => ({ ...value, cachedAt: new Date() });

const HIDDEN_FIELDS: Record<string, 'hidden' | 'blockedBy' | 'blocked'> = {
  'hidden-users-5': 'hidden',
  'blocked-by-users-2': 'blockedBy',
  'blocked-users-2': 'blocked',
};

beforeEach(() => {
  state.used = {};
  state.failures = [];
  // The hosts cache's createCachedObject reads its entries with one packed MGET.
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.fixture.redis.hosts[key];
      return entry ? revive(entry.value) : null;
    })
  );
  // The hidden and blocked users, one field each of the viewer's hidden-preferences hash.
  redisMock.redis.packed.hGet.mockImplementation(async (hashKey: string, field: string) => {
    const prefs = state.fixture.redis.hiddenPrefs;
    const list = HIDDEN_FIELDS[field];
    if (!prefs || !list || hashKey !== prefs.key) return null;
    return prefs.lists[list].map((id) => ({ id, username: `user${id}` }));
  });
  kysely.read
    .mockReset()
    .mockImplementation(async (strings: readonly string[], ...values: unknown[]) => {
      const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
      const st = state.fixture.expect.statements.find((s) => normalize(s.sql) === normalize(sql));
      if (!st) {
        state.failures.push(`a statement the fixture does not hold:\n${sql}`);
        return [];
      }
      state.used[st.name] = (state.used[st.name] ?? 0) + 1;
      if (JSON.stringify(values) !== JSON.stringify(st.args))
        state.failures.push(
          `${st.name} args ${JSON.stringify(values)}, fixture ${JSON.stringify(st.args)}`
        );
      // As the Kysely pools hand rows back: int8 parsed to a number, jsonb parsed.
      return st.rows.map((row) =>
        st.name === 'storylines' ? { ...row, previews: JSON.parse(row.previews as string) } : row
      );
    });
});

describe('feed-go remix-gallery golden: the service over each fixture', () => {
  it('finds the fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(4);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statements and answer`, async () => {
      state.fixture = fixture;
      const input = JSON.parse(fixture.request.input).json as { imageIds: number[] };
      const viewerId = fixture.request.viewerId;
      const result = await getRemixGalleryCardSummaries({
        imageIds: input.imageIds,
        browsingLevel: fixture.expect.level,
        storylinesFor:
          fixture.storylines === 'everyone'
            ? { viewer: viewerId ? { id: viewerId, isModerator: false } : undefined }
            : undefined,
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
