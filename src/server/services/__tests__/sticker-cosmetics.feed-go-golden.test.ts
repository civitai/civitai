import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getStickerCosmeticsSchema } from '~/server/schema/cosmetic.schema';

/**
 * The feed-go port of `cosmetic.getSticker` (apps/feed-go, DESIGN.md §40) is held to the fixtures in
 * apps/feed-go/testdata/golden/sticker-cosmetics: the cosmetic cache entries the service reads and the
 * answer it gives. Those fixtures are written by gen-sticker-cosmetics.mjs from TRANSCRIPTIONS of this
 * service; this test runs the real service (the router's input schema, getStickerCosmetics, its
 * cosmeticCache and the sticker-anchor parsers) over the same entries, so a transcription that drifts
 * from the code fails here, and feed-go's own golden test (internal/server/stickercosmetics_golden_test.go)
 * holds the port to the same fixtures.
 *
 * What is faked: the cache cluster only (the fixture's entries answer the packed MGET, a key the fixture
 * does not hold is absent). Every fixture's ids are answered by the cache, so the replica must never be
 * asked: a lookup fails the test. Each fixture imports the service afresh, so no per-process copy of a
 * cosmetic carries one fixture's entry into the next.
 */

type Fixture = {
  name: string;
  request: { input: string };
  redis: Record<string, { value: Record<string, unknown> }>;
  expect: { superjsonBody: string; devalueBody: string };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/sticker-cosmetics');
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

const state = { fixture: null as unknown as Fixture };

beforeEach(() => {
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
    keys.map((key) => {
      const entry = state.fixture.redis[key];
      return entry ? revive(entry.value) : null;
    })
  );
  dbMock.dbRead.cosmetic.findMany.mockReset();
  dbMock.dbWrite.cosmetic.findMany.mockReset();
});

describe('feed-go sticker-cosmetics golden: the service over each fixture', () => {
  it('finds the fixtures, with stickers, other types and notFound markers among them', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(6);
    const values = fixtures.flatMap((f) => Object.values(f.redis).map((e) => e.value));
    expect(values.filter((v) => v.type === 'Sticker').length).toBeGreaterThanOrEqual(10);
    expect(values.filter((v) => v.notFound === true).length).toBeGreaterThanOrEqual(1);
    expect(values.filter((v) => v.type && v.type !== 'Sticker').length).toBeGreaterThanOrEqual(2);
  });

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's answer`, async () => {
      state.fixture = fixture;
      vi.resetModules();
      const { getStickerCosmetics } = await import('~/server/services/cosmetic.service');
      const input = getStickerCosmeticsSchema.parse(JSON.parse(fixture.request.input).json);
      const result = await getStickerCosmetics(input);
      // Every id was answered by the cache: no lookup.
      expect(dbMock.dbRead.cosmetic.findMany).not.toHaveBeenCalled();
      expect(dbMock.dbWrite.cosmetic.findMany).not.toHaveBeenCalled();
      expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
        fixture.expect.superjsonBody
      );
      expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
        fixture.expect.devalueBody
      );
    });
  }
});
