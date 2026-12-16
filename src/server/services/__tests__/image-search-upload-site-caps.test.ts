import type { NextApiRequest } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The site-wide search-by-upload caps through the real limiter, read from the usage-limit registry
 * and its `usage-limits` KeyValue row. Production-like env, since the limiter exempts dev/test.
 */
vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isDev: false,
  isProd: true,
  isTest: false,
  isPreview: false,
}));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));

const { dbMock } = await import('~/__tests__/mocks/db.mock');
const { redisMock } = await import('~/__tests__/mocks/redis.mock');
const { resetUsageLimitConfigCache } = await import('~/server/services/usage-limit-config.service');
const { USAGE_LIMITS_KEY } = await import('~/shared/constants/usage-limits');
const { rateLimitMetaOf } = await import('~/server/utils/rate-limit-error');
const { claimSearchUploadSlot, claimSearchUploadSearchSlot } = await import(
  '~/server/services/image-search-upload.service'
);

const req = { headers: {}, socket: { remoteAddress: '10.0.0.1' } } as unknown as NextApiRequest;
const row = (limits: Record<string, unknown>) =>
  ({ key: USAGE_LIMITS_KEY, value: { version: 1, limits } } as never);

/** `count` attempts an hour ago in the bucket; resolves to the refusal, or undefined if admitted. */
async function claimWith(claim: (req: NextApiRequest) => Promise<void>, count: number) {
  redisMock.redis.packed.hGet.mockResolvedValue(
    Array.from({ length: count }, () => Date.now() - 60 * 60 * 1000)
  );
  const outcome = await claim(req).then(
    () => undefined,
    (e: unknown) => e as Error
  );
  if (redisMock.redis.packed.hGet.mock.calls.length === 0)
    throw new Error('harness broken: the limiter never read the bucket (check the env mock)');
  return outcome;
}

describe.each([
  ['uploads', claimSearchUploadSlot, 'search.image-uploads-site-daily'],
  ['search pages', claimSearchUploadSearchSlot, 'search.image-searches-site-daily'],
] as const)('the site-wide daily %s cap', (_name, claim, id) => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUsageLimitConfigCache();
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null as never);
    // The claim script admits; the limits are decided by the pre-check on the bucket read above it.
    redisMock.redis.eval.mockResolvedValue([1] as never);
  });

  it('admits a bucket the override would refuse while no override is set', async () => {
    expect(await claimWith(claim, 3)).toBeUndefined();
  });

  it(`follows a KeyValue override of ${id}, and its 429 names ${id}`, async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue(row({ [id]: { base: 3 } }));
    expect(await claimWith(claim, 2)).toBeUndefined();
    const refusal = await claimWith(claim, 3);
    expect(refusal).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(refusal?.message).toBe('Search by image is busy right now. Try again later.');
    const meta = rateLimitMetaOf(refusal);
    expect(meta).toMatchObject({ id });
    // Unlisted: the 429 never reports the site's counts.
    expect(meta).not.toHaveProperty('limit');
    expect(meta).not.toHaveProperty('used');
  });
});
