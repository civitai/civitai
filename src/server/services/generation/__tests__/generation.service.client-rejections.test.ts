import { describe, expect, it, vi } from 'vitest';

/**
 * civitai#3845 TIER 1, the half of the fix that does NOT live in the route.
 *
 * `/api/generation/data` delegates its catch to `handleEndpointError`, which classifies a plain
 * `Error` as a server fault and collapses it into a generic 500. A type `getGenerationData` has
 * no arm for is the caller's mistake, so it must raise a `BAD_REQUEST` TRPCError carrying its
 * text, which `handleEndpointError` passes through as `400 { message }`.
 */

// Collapse the heavy sibling-service graph — the arms under test are pure control
// flow, but importing generation.service pulls in DB / search-index / image infra.
import type * as ImageMediaVisibility from '~/server/utils/image-media-visibility';

vi.mock('~/server/redis/client', () => {
  const make = (): any => new Proxy(() => 'k', { get: () => make() });
  const keyProxy = make();
  return {
    redis: { packed: { get: vi.fn(), set: vi.fn(), mGet: vi.fn() }, get: vi.fn(), set: vi.fn() },
    sysRedis: { hGet: vi.fn() },
    REDIS_KEYS: keyProxy,
    REDIS_SYS_KEYS: keyProxy,
    REDIS_SUB_KEYS: keyProxy,
    withSysReadDeadline: vi.fn((p: Promise<unknown>) => p),
  };
});
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  getDbWithoutLagBatch: vi.fn(),
}));
vi.mock('~/server/search-index', () => ({ modelsSearchIndex: {} }));
vi.mock('~/server/services/common.service', () => ({ hasEntityAccess: vi.fn() }));
vi.mock('~/server/services/model-file.service', () => ({ getFilesForModelVersionCache: vi.fn() }));
vi.mock('~/server/redis/resource-data.redis', () => ({ resourceDataCache: {} }));
vi.mock('~/server/services/model.service', () => ({ getFeaturedModels: vi.fn() }));
vi.mock('~/server/services/model-version.service', () => ({
  getLinkedVaeIds: vi.fn(),
  bustMvCache: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({ imagesForModelVersionsCache: {} }));
// Visibility is covered by image-generation-data-visibility.behavior.test.ts.
vi.mock('~/server/services/image-visibility.service', () => ({
  assertImageVisibleToViewer: vi.fn(async () => ({ userId: 555, nsfwLevel: 1, postId: null })),
}));
vi.mock('~/server/utils/image-media-visibility', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageMediaVisibility>()),
  viewerCanSeeImageMedia: vi.fn(async () => true),
  viewerCanSeeSourceMedia: vi.fn(async () => true),
}));
vi.mock('~/server/services/generation/version-generation-state.service', () => ({
  getVisibleSystemWildcardSetIdsByVersionId: vi.fn(),
}));
vi.mock('~/server/utils/otel-helpers', () => ({
  withSpan: (_name: string, fn: () => unknown) => fn(),
}));

import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { getGenerationData } from '~/server/services/generation/generation.service';
import type { GetGenerationDataSchema } from '~/server/schema/generation.schema';

describe('generation.service — caller rejections are TRPCErrors, not plain Errors', () => {
  it('an unsupported generation data type raises BAD_REQUEST with its own text', async () => {
    const query = { type: 'bogus', id: 1 } as unknown as GetGenerationDataSchema;

    const thrown = await getGenerationData({ query, mediaViewer: {} as never }).then(
      () => undefined,
      (e: unknown) => e
    );

    // 🔴 Asserted as an instance AND by code AND by mapped status. `instanceof`
    // alone passes for any TRPCError — including an INTERNAL_SERVER_ERROR, which
    // is exactly the 500 this test exists to rule out.
    expect(thrown, 'the unsupported-type arm must still throw').toBeInstanceOf(TRPCError);
    expect((thrown as TRPCError).code).toBe('BAD_REQUEST');
    expect(getHTTPStatusCodeFromError(thrown as TRPCError)).toBe(400);
    // The text is client feedback and must survive verbatim — `handleEndpointError`
    // passes a non-JSON 4xx message through as `{ message: <this> }`.
    expect((thrown as TRPCError).message).toBe('unsupported generation data type');
  });

  it('INVARIANT: it is not a driver-authored message, so it is never genericized', async () => {
    // `isDriverAuthoredMessage` genericizes a 4xx whose text IS a driver error's
    // own. This message is ours, and no driver error is in the cause chain, so the
    // 400 keeps its detail. Green on both sides of the fix — recorded because the
    // "keeps its exact text" claim above depends on it.
    const { isDriverAuthoredMessage } = await import('~/server/utils/errorHandling');
    const query = { type: 'bogus', id: 1 } as unknown as GetGenerationDataSchema;
    const thrown = (await getGenerationData({ query, mediaViewer: {} as never }).then(
      () => undefined,
      (e: unknown) => e
    )) as TRPCError;

    expect(isDriverAuthoredMessage(thrown.message, thrown)).toBe(false);
  });
});
