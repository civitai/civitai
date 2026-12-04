import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as MeiliClient from '~/server/meilisearch/client';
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
 * the fixture's list, fresh) and the database (the liked tab's bookmark collections and their items).
 */

type Fixture = {
  name: string;
  request: { input: string; viewerId: number | null };
  official: { id: number; type: string }[];
  bookmarks: { collectionId: number; modelIds: number[] } | null;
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
}));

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

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async () => true,
}));

const { getResourceSelectModels } = await import('~/server/services/resource-select.service');

beforeEach(() => {
  state.requests = [];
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

  for (const fixture of fixtures) {
    it(`${fixture.name}: Node's search request and answer`, async () => {
      state.fixture = fixture;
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
    });
  }
});
