import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getStickerPlacementsSchema } from '~/server/schema/placement.schema';

/**
 * The feed-go port of `placement.getStickerPlacementsAndCounts` (apps/feed-go, DESIGN.md §30) is held
 * to the fixtures in apps/feed-go/testdata/golden/sticker-placements: the listing statement the service
 * sends, the cosmetic cache entries its kept-off check reads, the ids it looks up behind them, and the
 * answer it gives a signed-in viewer. Those fixtures are written by gen-sticker-placements.mjs from
 * TRANSCRIPTIONS of this service; this test runs the real service (the router's input schema,
 * getStickerPlacementsAndCounts, listStickerPlacementRows, keptOffPlacementIds over the real
 * cosmeticCache) over the same rows and entries, so a transcription that drifts from the code fails
 * here, and feed-go's own golden test (internal/server/stickerplacements_golden_test.go) holds the port
 * to the same fixtures.
 *
 * What is faked: the process boundaries only. The replica's Kysely client (the listing answered from
 * the fixture's rows after its text and parameters are checked), the replica's Prisma reads (the
 * cosmetic lookup for the cache's misses and the image ratings, each answered from the fixture's rows
 * after the ids are checked) and the cache cluster (the shared mock: the fixture's entries answer the
 * packed MGET, a key the fixture does not hold is absent). The clock is the fixture's instant, so no
 * entry reads as stale.
 */

type Lookup = { ids: number[]; rows: Record<string, number>[] };
type Fixture = {
  name: string;
  now: string;
  request: { input: string; viewerId: number };
  redis: Record<string, { value: Record<string, unknown> }>;
  expect: {
    listing: { sql: string; args: unknown[]; rows: Record<string, unknown>[] };
    lookups: { cosmetics?: Lookup; images?: Lookup };
    superjsonBody: string;
    devalueBody: string;
  };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/sticker-placements');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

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

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  used: { listing: 0, cosmetics: 0, images: 0 },
  failures: [] as string[],
}));

const kysely = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('~/server/db/kyselyDb.lazy', async () =>
  (await import('~/test-utils/kysely-raw-fake')).fakeKyselyDbLazy(kysely.read, kysely.write)
);

const { getStickerPlacementsAndCounts } = await import(
  '~/server/services/sticker-placement.service'
);

/** A Prisma `findMany({ where: { id: { in } } })` answered from a fixture lookup. */
const prismaLookup = (name: 'cosmetics' | 'images') =>
  (async (args: { where: { id: { in: number[] } } }) => {
    state.used[name]++;
    const lookup = state.fixture.expect.lookups[name];
    if (!lookup) {
      state.failures.push(
        `${name} looked up ${JSON.stringify(args.where)}; the fixture holds none`
      );
      return [];
    }
    if (JSON.stringify(args.where.id.in) !== JSON.stringify(lookup.ids))
      state.failures.push(
        `${name} looked up ${JSON.stringify(args.where.id.in)}, fixture ${JSON.stringify(
          lookup.ids
        )}`
      );
    return lookup.rows;
  }) as never;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.used = { listing: 0, cosmetics: 0, images: 0 };
  state.failures = [];
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.fixture.redis[key];
      return entry ? revive(entry.value) : null;
    })
  );
  dbMock.dbRead.cosmetic.findMany.mockReset().mockImplementation(prismaLookup('cosmetics'));
  dbMock.dbRead.image.findMany.mockReset().mockImplementation(prismaLookup('images'));
  kysely.read
    .mockReset()
    .mockImplementation(async (strings: readonly string[], ...values: unknown[]) => {
      const sql = strings.reduce((acc, piece, i) => acc + (i ? `$${i}` : '') + piece, '');
      const { listing } = state.fixture.expect;
      if (sql !== listing.sql) {
        state.failures.push(`a statement the fixture does not hold:\n${sql}`);
        return [];
      }
      state.used.listing++;
      if (JSON.stringify(values) !== JSON.stringify(listing.args))
        state.failures.push(
          `listing args ${JSON.stringify(values)}, fixture ${JSON.stringify(listing.args)}`
        );
      // As the Kysely pool hands rows back: jsonb parsed, timestamps as Dates.
      return listing.rows.map((row) => ({
        ...row,
        data: JSON.parse(row.data as string),
        createdAt: new Date(row.createdAt as string),
      }));
    });
});

describe('feed-go sticker-placements golden: the service over each fixture', () => {
  it('finds the fixtures, with rows, entries and both lookups between them', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(4);
    expect(fixtures.flatMap((f) => f.expect.listing.rows).length).toBeGreaterThanOrEqual(15);
    expect(fixtures.flatMap((f) => Object.keys(f.redis)).length).toBeGreaterThanOrEqual(5);
    expect(fixtures.filter((f) => f.expect.lookups.cosmetics).length).toBeGreaterThanOrEqual(2);
    expect(fixtures.filter((f) => f.expect.lookups.images).length).toBeGreaterThanOrEqual(2);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's statement, lookups and answer`, async () => {
      state.fixture = fixture;
      vi.setSystemTime(new Date(fixture.now));
      const input = getStickerPlacementsSchema.parse(JSON.parse(fixture.request.input).json);
      const result = await getStickerPlacementsAndCounts({
        imageIds: input.imageIds,
        viewerId: fixture.request.viewerId,
        isModerator: false,
      });
      expect(state.failures).toEqual([]);
      expect(state.used).toEqual({
        listing: 1,
        cosmetics: fixture.expect.lookups.cosmetics ? 1 : 0,
        images: fixture.expect.lookups.images ? 1 : 0,
      });
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});
