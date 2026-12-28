import { hashKey } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type * as ModelVersionService from '~/server/services/model-version.service';

/**
 * `/models/<id>` SSR prefetches `common.getEntityAccess` so the version's access state hydrates
 * instead of being fetched again on the client. That only works if the prefetch input produces the
 * same React Query key as the client's `useModelVersionPermission` query. The key is built from the
 * RAW input, so `entityId: 5` and `entityId: [5]` are different cache entries even though the
 * procedure's schema accepts both.
 *
 * Both that prefetch and `model.getCollectionShowcase`'s run only when the page can read the
 * answer: entity access for a version behind a live paid-access gate (the permission hook reads it
 * nowhere else), the showcase for a model that names a showcase collection (the procedure answers
 * null otherwise, and the accordion needs the id).
 */

type Resolver = (ctx: unknown) => Promise<{ redirect?: unknown; notFound?: boolean }>;

const captured = vi.hoisted(() => ({ resolver: undefined as Resolver | undefined }));
const getDefaultModelVersionMock = vi.hoisted(() => vi.fn());

vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: ({ resolver }: { resolver: Resolver }) => {
    captured.resolver = resolver;
    return vi.fn();
  },
}));

vi.mock('~/server/services/model-version.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelVersionService>()),
  getDefaultModelVersion: (...args: unknown[]) => getDefaultModelVersionMock(...args),
}));

import '~/pages/models/[id]/[[...slug]]';
import { modelVersionAccessInput } from '~/components/Model/ModelVersions/model-version.utils';

const MODEL_ID = 4201;
const VERSION_ID = 9137;
const SLUG = 'lantern-glow';

// tRPC's query key for a procedure call: [path, { input, type }]. React Query identifies cache
// entries by hashKey of that array.
const entityAccessKey = (input: unknown) =>
  hashKey([['common', 'getEntityAccess'], { input, type: 'query' }]);

const LIVE_GATE = { endsAt: null, timeframeDays: null };
const EXPIRED_GATE = { endsAt: new Date('2020-01-01T00:00:00.000Z'), timeframeDays: 7 };
const OPEN_GATE = { endsAt: new Date('2999-01-01T00:00:00.000Z'), timeframeDays: 7 };

type Gate = typeof LIVE_GATE | typeof EXPIRED_GATE | null;

const runSsr = async (
  query: Record<string, string> = {},
  {
    paidAccess = { [VERSION_ID]: LIVE_GATE } as Record<number, Gate>,
    meta = { showcaseCollectionId: 5501 } as Record<string, unknown> | null,
  } = {}
) => {
  if (!captured.resolver) throw new Error('resolver was never captured');
  getDefaultModelVersionMock.mockResolvedValue({ id: VERSION_ID, model: { id: MODEL_ID } });

  const prefetch = () => vi.fn(async () => undefined);
  const entityAccessPrefetch = prefetch();
  const showcasePrefetch = prefetch();
  const ssg = {
    model: {
      getById: {
        fetch: vi.fn(async () => ({
          id: MODEL_ID,
          name: 'Lantern Glow',
          nsfwLevel: 1,
          nsfw: false,
          status: 'Published',
          type: 'LORA',
          user: { id: 31 },
          meta,
          modelVersions: Object.entries(paidAccess).map(([versionId, gate]) => ({
            id: Number(versionId),
            paidAccess: gate,
          })),
        })),
      },
      getCollectionShowcase: { prefetch: showcasePrefetch },
    },
    hiddenPreferences: { getHidden: { prefetch: prefetch() } },
    common: { getEntityAccess: { prefetch: entityAccessPrefetch } },
    user: {
      getCreator: { prefetch: prefetch() },
      getEngagedModelVersions: { prefetch: prefetch() },
    },
    resourceReview: { getUserResourceReview: { prefetch: prefetch() } },
    blocks: { listForModel: { prefetch: prefetch() } },
    image: { getInfinite: { prefetchInfinite: prefetch() } },
  };

  const result = await captured.resolver({
    ctx: { params: { id: String(MODEL_ID), slug: [SLUG] }, query, req: { headers: {} } },
    ssg,
    session: null,
    features: {},
  });
  return { result, entityAccessPrefetch, showcasePrefetch };
};

describe('model page getEntityAccess prefetch', () => {
  it('prefetches under the same query key the client permission hook reads', async () => {
    const { result, entityAccessPrefetch } = await runSsr();

    expect(result.redirect).toBeUndefined();
    expect(entityAccessPrefetch).toHaveBeenCalledTimes(1);
    const [prefetchInput] = entityAccessPrefetch.mock.calls[0] as unknown as [unknown];
    expect(entityAccessKey(prefetchInput)).toBe(
      entityAccessKey(modelVersionAccessInput(VERSION_ID))
    );
    // Pinned literally: invalidations and other callers of this procedure use the array shape.
    expect(prefetchInput).toEqual({ entityId: [VERSION_ID], entityType: 'ModelVersion' });
  });

  it('uses the requested version when the URL names one', async () => {
    const requested = 7713;
    const { entityAccessPrefetch } = await runSsr(
      { modelVersionId: String(requested) },
      { paidAccess: { [VERSION_ID]: null, [requested]: LIVE_GATE } }
    );

    const [prefetchInput] = entityAccessPrefetch.mock.calls[0] as unknown as [unknown];
    expect(prefetchInput).toEqual({ entityId: [requested], entityType: 'ModelVersion' });
  });

  it('prefetches behind a timed gate whose window is still open', async () => {
    const { entityAccessPrefetch } = await runSsr({}, { paidAccess: { [VERSION_ID]: OPEN_GATE } });

    expect(entityAccessPrefetch).toHaveBeenCalledTimes(1);
  });

  it('skips it for a version with no gate, or a timed gate that has ended', async () => {
    // No gate on the version the page opens; another version's live gate must not count.
    const ungated = await runSsr({}, { paidAccess: { [VERSION_ID]: null, 7713: LIVE_GATE } });
    expect(ungated.result.redirect).toBeUndefined();
    expect(ungated.entityAccessPrefetch).not.toHaveBeenCalled();

    const ended = await runSsr({}, { paidAccess: { [VERSION_ID]: EXPIRED_GATE } });
    expect(ended.entityAccessPrefetch).not.toHaveBeenCalled();
  });

  it('control: a scalar entityId keys a different cache entry than the array form', () => {
    expect(entityAccessKey({ entityId: VERSION_ID, entityType: 'ModelVersion' })).not.toBe(
      entityAccessKey({ entityId: [VERSION_ID], entityType: 'ModelVersion' })
    );
  });
});

describe('model page getCollectionShowcase prefetch', () => {
  it('prefetches the showcase of a model that names one', async () => {
    const { showcasePrefetch } = await runSsr();

    expect(showcasePrefetch).toHaveBeenCalledTimes(1);
    expect(showcasePrefetch.mock.calls[0]).toEqual([{ id: MODEL_ID }]);
  });

  it('skips it for a model without a showcase collection', async () => {
    const empty = await runSsr({}, { meta: {} });
    expect(empty.result.redirect).toBeUndefined();
    expect(empty.showcasePrefetch).not.toHaveBeenCalled();

    const none = await runSsr({}, { meta: null });
    expect(none.showcasePrefetch).not.toHaveBeenCalled();
  });
});
