import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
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
 * hidden-preferences reads are the real code. A list the fixture's hash does not hold (`null`) is
 * filled by its real createUserCache callback: the database's rows are the fixture's `fills` (Prisma,
 * after the statement's text, arguments and pool are checked), and the field it writes back (packed
 * hSet) must be the fixture's `written` value, which feed-go's write-back is held to byte for byte.
 */

type Statement = { name: string; sql: string; args: unknown[]; rows: Record<string, unknown>[] };
/** A missing hidden-preferences list: its callback's statement, its pool, its rows, what it writes. */
type Fill = {
  list: 'hidden' | 'blockedBy' | 'blocked';
  field: string;
  db: 'read' | 'write';
  sql: string;
  args: unknown[];
  rows: Record<string, unknown>[];
  written: { value: unknown };
};
type Fixture = {
  name: string;
  request: { host: string; input: string; viewerId: number | null };
  storylines: 'everyone' | 'none';
  redis: {
    hosts: Record<string, { value: { hostId: number; notFound?: boolean } }>;
    hiddenPrefs: {
      key: string;
      lists: { hidden: number[] | null; blockedBy: number[] | null; blocked: number[] | null };
      fills: Fill[];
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
  fills: {} as Record<string, number>,
  writes: [] as { key: string; field: string; value: unknown }[],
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

/** A Prisma `$queryRaw` tagged template on `db`: one of the fixture's fills, flattened as Prisma does. */
const fillAnswer =
  (db: Fill['db']) =>
  async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const statement = Prisma.sql(strings, ...values);
    const fill = state.fixture.redis.hiddenPrefs?.fills.find(
      (f) =>
        normalize(f.sql) === normalize(statement.text) &&
        JSON.stringify(f.args) === JSON.stringify(statement.values)
    );
    if (!fill) {
      state.failures.push(
        `a fill the fixture does not hold (${db}):\n${statement.text}\n${JSON.stringify(
          statement.values
        )}`
      );
      return [];
    }
    if (fill.db !== db) state.failures.push(`${fill.field} filled from ${db}, fixture ${fill.db}`);
    state.fills[fill.field] = (state.fills[fill.field] ?? 0) + 1;
    return fill.rows;
  };

beforeEach(() => {
  state.used = {};
  state.failures = [];
  state.fills = {};
  state.writes = [];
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
    return prefs.lists[list]?.map((id) => ({ id, username: `user${id}` })) ?? null;
  });
  // A fill's write-back (createUserCache's get).
  redisMock.redis.packed.hSet.mockImplementation(
    async (key: string, field: string, value: unknown) => {
      state.writes.push({ key, field, value });
      return 1;
    }
  );
  dbMock.dbRead.$queryRaw.mockImplementation(fillAnswer('read'));
  dbMock.dbWrite.$queryRaw.mockImplementation(fillAnswer('write'));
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
  it('finds the fixtures, a missing list of each kind among them', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(7);
    const filled = fixtures.flatMap((f) => f.redis.hiddenPrefs?.fills.map((x) => x.list) ?? []);
    expect(new Set(filled)).toEqual(new Set(['hidden', 'blockedBy', 'blocked']));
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
      const fills = fixture.redis.hiddenPrefs?.fills ?? [];
      // Each missing list read once, and written back as the fixture holds it; nothing else written.
      expect(state.fills).toEqual(Object.fromEntries(fills.map((f) => [f.field, 1])));
      const byField = (a: { field: string }, b: { field: string }) =>
        a.field.localeCompare(b.field);
      const prefsWrites = state.writes.filter((w) => w.key.endsWith(':hidden-prefs'));
      expect(JSON.parse(JSON.stringify(prefsWrites.sort(byField)))).toEqual(
        fills
          .map((f) => ({
            key: fixture.redis.hiddenPrefs?.key,
            field: f.field,
            value: f.written.value,
          }))
          .sort(byField)
      );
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
