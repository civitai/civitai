import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HostsCache from '~/server/services/remix-gallery-hosts.cache';
import type * as UserPreferencesService from '~/server/services/user-preferences.service';
import { boundExcludedUserIds } from '~/server/utils/excluded-user-ids';

/**
 * The feed-go port of `placement.getRemixGalleryCardSummaries` (apps/feed-go, DESIGN.md §22) is held to
 * the fixtures in apps/feed-go/testdata/golden/remix-gallery: the statements the service sends and the
 * answer it gives for the rows each fixture's replica holds. Those fixtures are written by
 * gen-remix-gallery.mjs from TRANSCRIPTIONS of this service; this test runs the real service over the
 * same rows, so a transcription that drifts from the code fails here, and feed-go's own golden test
 * (internal/server/remixgallery_golden_test.go) holds the port to the same fixtures.
 *
 * What is faked: the replica (each statement answered from the fixture's rows, after its text and
 * arguments are checked), the hosts cache's Redis (a cached host is answered from the fixture's cache;
 * a miss runs the real lookup statement, `queryHostsWithEntries`), and the viewer's hidden and blocked
 * users (the fixture's lists, through the real cap, `boundExcludedUserIds`).
 */

type Statement = { name: string; sql: string; args: unknown[]; rows: Record<string, unknown>[] };
type Fixture = {
  name: string;
  request: { host: string; input: string; viewerId: number | null };
  storylines: 'everyone' | 'none';
  redis: {
    hosts: Record<string, { value: { hostId: number; notFound?: boolean } }>;
    hiddenPrefs: { lists: { hidden: number[]; blockedBy: number[]; blocked: number[] } } | null;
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

vi.mock('~/server/services/remix-gallery-hosts.cache', async (importOriginal) => {
  const real = await importOriginal<typeof HostsCache>();
  return {
    ...real,
    // createCachedObject's answer over the fixture's cache: an entry's hostId, nothing for a
    // notFound marker, and the real lookup over the misses (unique int4 ids, in order).
    getRemixGalleryHostsWithEntries: async (hostIds: number[]) => {
      const ids = [...new Set(hostIds)].filter((id) => Number.isInteger(id) && id <= 2147483647);
      const out = new Set<number>();
      const misses: number[] = [];
      for (const id of ids) {
        const cached = state.fixture.redis.hosts[`packed:caches:remix-gallery-hosts:${id}`];
        if (!cached) misses.push(id);
        else if (!cached.value.notFound) out.add(cached.value.hostId);
      }
      if (misses.length) for (const id of await real.queryHostsWithEntries(misses)) out.add(id);
      return out;
    },
  };
});

vi.mock('~/server/services/user-preferences.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserPreferencesService>()),
  getBlockedPairIds: async () => {
    const lists = state.fixture.redis.hiddenPrefs?.lists;
    return boundExcludedUserIds([], lists?.blockedBy ?? [], lists?.blocked ?? []);
  },
  HiddenUsers: {
    getCached: async () =>
      (state.fixture.redis.hiddenPrefs?.lists.hidden ?? []).map((id) => ({ id, username: null })),
  },
}));

const { getRemixGalleryCardSummaries } = await import('~/server/services/remix-gallery.service');

beforeEach(() => {
  state.used = {};
  state.failures = [];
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
