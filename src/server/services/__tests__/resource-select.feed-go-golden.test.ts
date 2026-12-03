import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import * as devalue from 'devalue';
import superjson from 'superjson';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as MeiliClient from '~/server/meilisearch/client';
import type * as ModelsIndex from '~/server/search-index/models.search-index';
import type * as CacheHelpers from '~/server/utils/cache-helpers';
import { getResourceSelectSchema } from '~/server/schema/model.schema';

/**
 * The feed-go port of `model.getResourceSelect` (apps/feed-go, DESIGN.md §23) is held to the fixtures
 * in apps/feed-go/testdata/golden/resource-select: the search request the service sends and the answer
 * it gives for the search response each fixture holds. gen-resource-select.mjs writes them from
 * TRANSCRIPTIONS of the filter and the hit transform; this test runs the REAL service, through the real
 * input schema, so a transcription that drifts from the code fails here, and feed-go's golden test
 * (internal/server/resourceselect_golden_test.go) holds the port to the same fixtures.
 *
 * Faked: the search backend (answers the fixture's response, records the request), the Flipt reads
 * coverageAudience makes (generation-coverage-next and generation-loading-open-to-all on, as in
 * production), and the official-models cache read (the fixture's list).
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

// Hand-listed, as resource-select-lookup.test.ts does: `model.service` is a hub.
vi.mock('~/server/services/model.service', () => ({
  getFeaturedModels: vi.fn(async () => []),
  getRecentlyBid: vi.fn(async () => []),
  getRecentlyManuallyAdded: vi.fn(async () => []),
  getRecentlyRecommended: vi.fn(async () => []),
}));

vi.mock('~/server/services/user.service', () => ({
  // The liked tab's ids, as the fixture's bookmark collection holds them.
  getUserBookmarkedModels: vi.fn(async () => state.fixture.bookmarks?.modelIds ?? []),
}));

vi.mock('~/server/search-index/models.search-index', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelsIndex>()),
  getModelSearchIndexRecords: vi.fn(async () => {
    throw new Error('the pinned first page is not a fixture');
  }),
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async () => true,
}));

vi.mock('~/server/utils/cache-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof CacheHelpers>()),
  fetchThroughCache: async () => state.fixture.official,
}));

const { getResourceSelectModels } = await import('~/server/services/resource-select.service');

beforeEach(() => {
  state.requests = [];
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
