import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TRPCError } from '@trpc/server';
// 🔴 STATIC imports, deliberately — do NOT move these back to an
// `await import(...)` inside a test body / helper. `model.service` is a
// ~4800-line module that transitively pulls the heavy image/search service
// graph; its cold TS transform + import is the dominant cost of this file and
// Vitest charges it to whichever test first triggers it. As a per-test dynamic
// import that put ~99.9% of the file's runtime inside ONE test's `testTimeout`
// budget. MEASURED locally: 2726ms of a 2730ms file under a 4-CPU quota, and
// the share is invariant to CPU (99.86% unconstrained vs 99.85% under quota).
// PROJECTED, not measured, on the CI runner: applying that invariant share to
// the observed ~44.3s file total puts the worst test at ~44.2s of a 60s
// ceiling. The projection is corroborated by the failure signature — ONE test
// timing out rather than the file being uniformly slow — and by the same file
// passing at 45.3s on a faster runner and timing out at 60.2s on a slower one
// with byte-identical code. Hoisted to module scope the same work happens during Vitest's
// COLLECTION phase, which no `testTimeout`/`hookTimeout` bounds, so the cliff
// is removed rather than moved. `vi.mock` calls below are hoisted above these
// imports by Vitest's transform, so the mocks still apply.
import { getModelsRaw } from '~/server/services/model.service';
import { MeiliCallTimeoutError } from '~/server/meilisearch/client';
import type * as MeiliClient from '~/server/meilisearch/client';
import type * as RedisClient from '~/server/redis/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
redisMock.redis.packed.get.mockImplementation(async () => null);
redisMock.redis.packed.set.mockImplementation(async () => undefined);

/**
 * DIRECT test of the transient-error widening in getModelsRaw — the Meili search
 * behind the models feed read (getModelsFeed, model.getAll's before its Node implementation was deleted ->
 * getModelsWithImagesAndModelVersions -> getModelsRaw). Its catch previously
 * only converted civitai's own MeiliCallTimeoutError to a retryable TRPCError
 * SERVICE_UNAVAILABLE; every OTHER transient Meili error (the SDK's own
 * MeiliSearchCommunicationError 408/429/5xx, gateway 502/503/504, network drop)
 * fell through `throw err` as a raw Error -> getModelsFeed's
 * throwDbError wrapped it as TRPCError INTERNAL_SERVER_ERROR -> a 500 (invisible
 * in Axiom). The fix widens the catch to isTransientMeiliError so a transient
 * brownout surfaces as SERVICE_UNAVAILABLE (503). A non-transient error is NOT
 * converted and rethrows unchanged.
 *
 * This drives the REAL getModelsRaw. model.service transitively imports the
 * `event-engine-common` submodule ONLY through image.service (value import) +
 * flipt/client (isFlipt) — both of which are used LATER than the Meili catch, so
 * stubbing them (a) breaks the missing-submodule import chain that would
 * otherwise block loading model.service in the unit env and (b) never affects
 * the throw path under test (the catch fires before either is reached).
 */

const { mockSearch, capturedQueries } = vi.hoisted(() => ({
  mockSearch: vi.fn(),
  capturedQueries: [] as { sql: string; values: unknown[] }[],
}));

// Keep the REAL isTransientMeiliError + MeiliCallTimeoutError (the classifier the
// widened catch calls); only drive the connection surface. withMeili is a
// passthrough so whatever `search` rejects with reaches getModelsRaw's catch
// unchanged.
vi.mock('~/server/meilisearch/client', async (importOriginal) => {
  const actual = await importOriginal<typeof MeiliClient>();
  return {
    ...actual,
    searchClient: { index: () => ({ search: mockSearch }) },
    withMeili: (_op: string, fn: () => unknown) => fn(),
  };
});

// Break the `event-engine-common` submodule import chain (absent from the
// checkout → blocks importing the real model.service otherwise) + keep the
// import light. All stubbed members are only reached AFTER the Meili catch.
vi.mock('~/server/services/image.service', () => ({
  getImagesForModelVersion: vi.fn(),
  getImagesForModelVersionCache: vi.fn(),
  queueImageSearchIndexUpdate: vi.fn(),
}));
vi.mock('~/server/flipt/client', () => ({ isFlipt: vi.fn().mockResolvedValue(false) }));

// #3041 ("server-enforced blocked browsing tags") inserted a call to
// enforceBlockedBrowsingTagsForModels(input, viewer) at the TOP of getModelsRaw,
// BEFORE the Meili try/catch under test. Its real body runs redis.get /
// safeError logging / system-cache / DB — orthogonal to the transient-error
// path, but it would throw (or short-circuit) before the assertions here. Stub
// it as a no-op that returns the "not empty" sentinel so getModelsRaw proceeds
// into the Meili path exactly as before. Real return shape (origin/main):
// `Promise<{ emptyResult: boolean }>` — getModelsRaw does
// `if (blockedEnforcement.emptyResult) return { items: [], isPrivate: false }`,
// so emptyResult:false lets it continue. This is the minimal seam (one
// orthogonal service fn) — it won't rot on a future redis/db refactor.
vi.mock('~/server/services/blocked-browsing-tags.service', () => ({
  enforceBlockedBrowsingTagsForModels: vi.fn().mockResolvedValue({ emptyResult: false }),
}));

// All three pools: kyselyDb builds a client per tier at module load, so a
// missing one fails the import rather than the code under test.
vi.mock('~/server/db/pgDb', () => ({
  pgDbRead: {
    cancellableQuery: vi.fn(async (query: { sql: string; values: unknown[] }) => {
      capturedQueries.push(query);
      return { result: async () => [], cancel: async () => undefined };
    }),
  },
  pgDbWrite: {},
  pgDbReadLong: {},
}));
const makeCommunicationError = (statusCode: number) => {
  const e = new Error(statusCode === 408 ? 'Request Timeout' : 'Service Unavailable') as Error & {
    name: string;
    statusCode: number;
  };
  e.name = 'MeiliSearchCommunicationError';
  e.statusCode = statusCode;
  return e;
};

// Minimal input that reaches the Meili block: `if (query && searchClient &&
// (!ids || ids.length === 0))`. Only query/take/browsingLevel/ids are read
// before the throw; the rest are optional. Cast — the full GetAllModelsOutput
// shape is irrelevant to the catch path.
function callGetModelsRaw() {
  return getModelsRaw({
    input: { query: 'foo', browsingLevel: 1, take: 10 } as never,
  });
}

describe('getModelsRaw — transient Meili error → TRPCError SERVICE_UNAVAILABLE (tRPC model.getAll path)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([408, 429, 500, 502, 503, 504])(
    'converts a raw SDK MeiliSearchCommunicationError(statusCode=%i) → TRPCError SERVICE_UNAVAILABLE (the widening; fails against the narrow instanceof-only catch)',
    async (status) => {
      mockSearch.mockRejectedValue(makeCommunicationError(status));
      await expect(callGetModelsRaw()).rejects.toMatchObject({
        name: 'TRPCError',
        code: 'SERVICE_UNAVAILABLE',
      });
    }
  );

  it('preserves civitai MeiliCallTimeoutError → TRPCError SERVICE_UNAVAILABLE', async () => {
    mockSearch.mockRejectedValue(new MeiliCallTimeoutError('timeout'));
    await expect(callGetModelsRaw()).rejects.toMatchObject({
      name: 'TRPCError',
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('does NOT convert a non-transient SDK 400 (malformed filter) — rethrows the raw error, NOT a TRPCError', async () => {
    const original = makeCommunicationError(400);
    mockSearch.mockRejectedValue(original);
    await expect(callGetModelsRaw()).rejects.toBe(original);
    await expect(callGetModelsRaw()).rejects.not.toBeInstanceOf(TRPCError);
  });

  it('does NOT convert a generic app error (null deref) — rethrows the raw error, NOT a TRPCError', async () => {
    const original = new Error('cannot read properties of undefined');
    mockSearch.mockRejectedValue(original);
    await expect(callGetModelsRaw()).rejects.toBe(original);
    await expect(callGetModelsRaw()).rejects.not.toBeInstanceOf(TRPCError);
  });
});

/**
 * The search box over a creator's own models (folder editor, showcase picker) sends `username` +
 * `query`. The index answers the site-wide top `take` hits, so that creator's models were mostly
 * missing, and an index brownout failed the picker with a toast on every keystroke.
 */
describe('getModelsRaw — query on a creator list', () => {
  beforeEach(() => {
    capturedQueries.length = 0;
    mockSearch.mockReset().mockRejectedValue(makeCommunicationError(503));
    dbMock.dbRead.user.findUnique.mockResolvedValue({ id: 42 } as never);
  });

  it.each(['username', 'user'])(
    'matches the name in SQL, escaped, without asking the index (%s)',
    async (creatorKey) => {
      await getModelsRaw({
        input: { browsingLevel: 1, take: 10, [creatorKey]: 'maker', query: '50%_off' } as never,
      });
      expect(mockSearch).not.toHaveBeenCalled();
      expect(capturedQueries).toHaveLength(1);
      expect(capturedQueries[0].sql).toContain(`m."name" ILIKE ?`);
      expect(capturedQueries[0].values).toContain('%50\\%\\_off%');
    }
  );

  it('applies no name match when the caller passes the index hits as ids', async () => {
    await getModelsRaw({
      input: { browsingLevel: 1, take: 10, username: 'maker', query: 'cat', ids: [7] } as never,
    });
    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0].sql).not.toContain('ILIKE');
  });

  // /api/v1/models sends `ids: []` for a search with no hits and discards the page.
  it('runs no name-match query for an empty ids list', async () => {
    mockSearch.mockResolvedValue({ hits: [] });
    await getModelsRaw({
      input: { browsingLevel: 1, take: 10, username: 'maker', query: 'cat', ids: [] } as never,
    });
    expect(capturedQueries).toHaveLength(0);
  });
});
