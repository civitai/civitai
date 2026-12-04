import { pack, unpack } from 'msgpackr';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as MeiliClient from '~/server/meilisearch/client';
import type * as ModelsSearchIndex from '~/server/search-index/models.search-index';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';
import { getResourceSelectSchema } from '~/server/schema/model.schema';

/**
 * The feed-go port of `model.getResourceSelect` (apps/feed-go, DESIGN.md §23) is held to the fixtures
 * in apps/feed-go/testdata/golden/resource-select: the search request the service sends and the answer
 * it gives for the search response each fixture holds. gen-resource-select.mjs writes them from
 * TRANSCRIPTIONS of the filter and the hit transform; this test runs the REAL service, through the real
 * input schema, so a transcription that drifts from the code fails here, and feed-go's golden test
 * (internal/server/resourceselect_golden_test.go) holds the port to the same fixtures.
 *
 * Faked: the process boundaries only. The search backend (answers the fixture's response, records the
 * request), the Flipt reads coverageAudience makes (generation-coverage-next and
 * generation-loading-open-to-all on, as in production), the cache cluster (the official-models entry is
 * the fixture's list, fresh; the official-pin record cache holds the fixture's packed entries, read
 * back with msgpackr's `unpack` as the packed read does) and the database (the liked tab's bookmark
 * collections and their items; a pinned page's index records, for the cold-cache run).
 *
 * A pinned first page is answered twice: from the warm record cache (the bytes feed-go reads and
 * answers from) and cold, its records built by `getModelSearchIndexRecords` (here the fixture's values,
 * revived without msgpackr). Both must give the fixture's bytes, so a record that does not survive the
 * cache's msgpackr round trip as superjson writes it fails here, and the cold run's writes must be the
 * fixture's entries (key, value and their key order, EX 60).
 */

type Fixture = {
  name: string;
  request: { input: string; viewerId: number | null };
  official: { id: number; type: string }[];
  bookmarks: { collectionId: number; modelIds: number[] } | null;
  pin: {
    key: string;
    entries: { id: number; packed: string; value: Record<string, unknown> }[];
  } | null;
  expect: {
    search: Record<string, unknown>;
    meiliResponse: string;
    superjsonBody: string;
    devalueBody: string;
  };
};

const dir = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden/resource-select');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')));

const state = vi.hoisted(() => ({
  fixture: null as unknown as Fixture,
  requests: [] as Record<string, unknown>[],
  // The cache cluster's packed entries by key, and the index records the cold run builds.
  store: {} as Record<string, Buffer>,
  built: [] as number[][],
}));

/** JSON-with-markers (testdata/golden/pack.mjs) -> the JS value, without msgpackr. */
function revive(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    const o = v as Record<string, unknown>;
    if (keys.length === 1 && keys[0] === '$date') return new Date(o.$date as string);
    if (keys.length === 1 && keys[0] === '$undefined') return undefined;
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = revive(o[k]);
    return out;
  }
  return v;
}

/** A cache value without its `cachedAt` (the stamp is the time of the write). */
function withoutCachedAt(v: unknown) {
  const { cachedAt: _cachedAt, ...rest } = v as Record<string, unknown>;
  return rest;
}

vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<typeof MeiliClient>()),
  searchClient: { index: (uid: string) => ({ uid }) },
  isTransientMeiliError: () => false,
  withMeiliResourceSelect: (fn: (signal?: AbortSignal) => unknown) => fn(undefined),
  searchWithSignal: async (
    index: { uid: string },
    query: string,
    request: Record<string, unknown>
  ) => {
    // meilisearch-js posts `{ q, ...params }`; JSON.stringify drops an undefined param.
    state.requests.push(JSON.parse(JSON.stringify({ index: index.uid, q: query, ...request })));
    return JSON.parse(state.fixture.expect.meiliResponse);
  },
}));

// getModelSearchIndexRecords (the cold run's lookup): the fixture's records for the ids asked, in
// their order, an id with a notFound entry left out, as the real builder leaves an unpublished model out.
vi.mock('~/server/search-index/models.search-index', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelsSearchIndex>()),
  getModelSearchIndexRecords: async (ids: number[]) => {
    state.built.push(ids);
    return ids
      .map((id) => state.fixture.pin?.entries.find((e) => e.id === id)?.value)
      .filter((v) => v && !v.notFound)
      .map((v) => withoutCachedAt(revive(v)));
  },
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async () => true,
}));

const { getResourceSelectModels } = await import('~/server/services/resource-select.service');

beforeEach(() => {
  state.requests = [];
  state.store = {};
  state.built = [];
  redisMock.redis.packed.mGet
    .mockReset()
    .mockImplementation(async (keys: string[]) =>
      keys.map((key) => (state.store[key] ? unpack(state.store[key]) : null))
    );
  redisMock.redis.packed.set.mockReset().mockImplementation(async () => 'OK');
  // getOfficialModelIds' fetchThroughCache entry: the fixture's list, cached now.
  redisMock.redis.packed.get.mockImplementation(async (key: string) =>
    key === REDIS_KEYS.CACHES.OFFICIAL_MODELS
      ? { data: state.fixture.official, cachedAt: Date.now() }
      : null
  );
  // getUserBookmarkedModels: the viewer's bookmark collections (both the ensure step looks for), then
  // the Model collection's items.
  dbMock.dbRead.collection.findMany.mockImplementation(async () => {
    const b = state.fixture.bookmarks;
    return b
      ? [
          { id: b.collectionId, type: 'Model' },
          { id: b.collectionId + 1, type: 'Article' },
        ]
      : [];
  });
  dbMock.dbRead.collectionItem.findMany.mockImplementation(
    async ({ where }: { where: { collectionId: number } }) => {
      const b = state.fixture.bookmarks;
      return b && where.collectionId === b.collectionId
        ? b.modelIds.map((modelId) => ({ modelId }))
        : [];
    }
  );
});

describe('feed-go resource-select golden: the service over each fixture', () => {
  it('finds the fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(7);
  });

  it('holds pinned first pages, on the key feed-go reads', () => {
    const pinned = fixtures.filter((f) => f.pin);
    expect(pinned.length).toBeGreaterThanOrEqual(2);
    for (const f of pinned) expect(f.pin?.key).toBe(REDIS_KEYS.CACHES.RESOURCE_SELECT_OFFICIAL_PIN);
  });

  const run = async (fixture: Fixture) => {
    state.fixture = fixture;
    state.requests = [];
    const input = getResourceSelectSchema.parse(JSON.parse(fixture.request.input).json);
    const viewerId = fixture.request.viewerId;
    const result = await getResourceSelectModels(input, {
      user: viewerId ? { id: viewerId, tier: 'free', isModerator: false } : undefined,
    });
    expect(state.requests).toEqual([{ index: 'models_v9', ...fixture.expect.search }]);
    expect(JSON.stringify({ result: { data: superjson.serialize(result) } })).toBe(
      fixture.expect.superjsonBody
    );
    expect(JSON.stringify({ result: { data: devalue.stringify(result) } })).toBe(
      fixture.expect.devalueBody
    );
  };
  const pinWrites = () =>
    redisMock.redis.packed.set.mock.calls.filter(([key]) =>
      String(key).startsWith(`${REDIS_KEYS.CACHES.RESOURCE_SELECT_OFFICIAL_PIN}:`)
    );

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's search request and answer`, async () => {
      // A warm record cache: the fixture's bytes, which feed-go answers from.
      for (const e of fixture.pin?.entries ?? [])
        state.store[`${fixture.pin!.key}:${e.id}`] = Buffer.from(e.packed, 'base64');
      await run(fixture);
      // Every record came from the cache: nothing built, nothing written.
      expect(state.built).toEqual([]);
      expect(pinWrites()).toEqual([]);
    });
  }

  for (const fixture of fixtures.filter((f) => f.pin)) {
    it(`${fixture.name}: the same answer from a cold record cache, and the entries it writes`, async () => {
      await run(fixture);
      const ids = fixture.pin!.entries.map((e) => e.id);
      expect(state.built).toEqual([ids]);
      // The fill writes each id's entry: the fixture's bytes but for the `cachedAt` stamp.
      const byKey = (a: { key: unknown }, b: { key: unknown }) =>
        String(a.key).localeCompare(String(b.key));
      const writes = pinWrites()
        .map(([key, value, options]) => ({
          key,
          packed: Buffer.from(pack(withoutCachedAt(value))).toString('base64'),
          options,
        }))
        .sort(byKey);
      expect(writes).toEqual(
        fixture.pin!.entries
          .map((e) => ({
          key: `${fixture.pin!.key}:${e.id}`,
          packed: Buffer.from(
            pack(withoutCachedAt(unpack(Buffer.from(e.packed, 'base64'))))
          ).toString('base64'),
            options: e.value.notFound ? { EX: 60, NX: true } : { EX: 60 },
          }))
          .sort(byKey)
      );
    });
  }
});
