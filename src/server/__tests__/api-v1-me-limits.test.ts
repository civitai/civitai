import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EndpointHelpers from '~/server/utils/endpoint-helpers';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type { SessionUser } from '~/types/session';

// claimRateLimitAttempt admits everything under isTest; the read cap below needs it to count.
vi.mock('~/env/other', () => ({ isDev: false, isProd: true, isTest: false, isPreview: false }));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
const { getUsageLimits } = vi.hoisted(() => ({
  getUsageLimits: vi.fn(async () => ({ limits: [] as unknown[] })),
}));
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof EndpointHelpers>()),
  AuthedEndpoint: (handler: unknown) => handler,
}));
vi.mock('~/server/services/usage-limits.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getUsageLimits,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { userRouter } from '~/server/routers/user.router';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';
import { USAGE_LIMITS_KEY } from '~/shared/constants/usage-limits';

const handler = (await import('~/pages/api/v1/me/limits')).default as unknown as (
  req: NextApiRequest,
  res: NextApiResponse,
  user: SessionUser
) => Promise<void>;

const USER = {
  id: 990000001,
  username: 'u',
  tier: 'free',
  muted: false,
  onboarding: 0xff,
  isModerator: false,
  createdAt: new Date(2020, 0, 1),
} as unknown as SessionUser;

async function call({
  context = {},
  query = {},
}: { context?: Record<string, unknown>; query?: Record<string, string | string[]> } = {}) {
  const out = { status: 0, body: undefined as unknown, headers: {} as Record<string, string> };
  const req = { method: 'GET', headers: {}, query, context } as unknown as NextApiRequest;
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(value: unknown) {
      out.body = value;
      return res;
    },
    setHeader(name: string, value: string) {
      out.headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader: () => undefined,
  } as unknown as NextApiResponse;
  await handler(req, res, USER);
  return out;
}

const token = (tokenScope: bigint) => ({
  tokenScope,
  apiKeyId: 3,
  subject: { type: 'apiKey', id: 3 },
});

beforeEach(() => getUsageLimits.mockClear());

describe('GET /api/v1/me/limits', () => {
  it.each([
    ['a cookie session, as Full', {}, TokenScope.Full],
    ['a full-access key', token(TokenScope.Full), TokenScope.Full],
    ['a UserRead key', token(TokenScope.UserRead), TokenScope.UserRead],
    ['a MediaWrite key', token(TokenScope.MediaWrite), TokenScope.MediaWrite],
    [
      'a key with both',
      token(TokenScope.UserRead | TokenScope.MediaWrite),
      TokenScope.UserRead | TokenScope.MediaWrite,
    ],
  ])('serves %s, privately and uncached', async (_label, context, tokenScope) => {
    const res = await call({ context });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ limits: [] });
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(getUsageLimits).toHaveBeenCalledWith(
      expect.objectContaining({ user: USER, tokenScope })
    );
  });

  it('refuses a key with neither scope, before reading anything', async () => {
    const res = await call({ context: token(TokenScope.ModelsRead | TokenScope.ModelsWrite) });
    expect(res.status).toBe(403);
    expect(getUsageLimits).not.toHaveBeenCalled();
  });

  it('takes ids as a comma list or repeated params', async () => {
    await call({ query: { ids: 'posts.daily, posts.hourly' } });
    expect(getUsageLimits).toHaveBeenLastCalledWith(
      expect.objectContaining({ ids: ['posts.daily', 'posts.hourly'] })
    );
    await call({ query: { ids: ['posts.daily', 'posts.hourly'] } });
    expect(getUsageLimits).toHaveBeenLastCalledWith(
      expect.objectContaining({ ids: ['posts.daily', 'posts.hourly'] })
    );
  });

  it('rejects an oversized ids list', async () => {
    const res = await call({
      query: { ids: Array.from({ length: 21 }, (_, i) => `x${i}`).join(',') },
    });
    expect(res.status).toBe(400);
    expect(getUsageLimits).not.toHaveBeenCalled();
  });
});

/**
 * `account.usage-limit-reads` caps `user.getUsageLimits` and this route together, in one bucket,
 * and the `usage-limits` row can switch it off. Both run against a bucket already holding the
 * full minute's attempts.
 */
describe('account.usage-limit-reads', () => {
  const ID = 'account.usage-limit-reads';
  const CAP = 60;
  const hGet = redisMock.redis.packed.hGet;
  const caller = () =>
    userRouter.createCaller({
      acceptableOrigin: true,
      user: USER,
      apiKeyId: null,
      tokenScope: TokenScope.Full,
      req: { method: 'GET', headers: {}, socket: {}, query: {}, context: {} },
      res: { setHeader: () => undefined },
      cache: { edgeTTL: 0 },
      features: {},
      track: { userActivity: vi.fn() },
    } as never);
  /** The buckets read: (cache key, field). */
  const bucketsRead = () => hGet.mock.calls.map(([key, field]) => `${key} ${field}`);

  beforeEach(() => {
    resetUsageLimitConfigCache();
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null as never);
    const at = Date.now() - 10_000;
    hGet.mockReset();
    hGet.mockResolvedValue(Array.from({ length: CAP }, () => at) as never);
  });
  afterEach(() => hGet.mockReset());

  it('refuses both callers past the cap, from one bucket, with the limit named', async () => {
    const trpcError = await caller()
      .getUsageLimits()
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(rateLimitMetaOf(trpcError)).toMatchObject({ id: ID, limit: CAP, used: CAP });
    const trpcBuckets = bucketsRead();

    hGet.mockClear();
    const res = await call();
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ rateLimit: { id: ID, limit: CAP } });
    expect(res.headers['retry-after']).toBe(
      String((res.body as { rateLimit: { retryAfterSeconds: number } }).rateLimit.retryAfterSeconds)
    );
    expect(bucketsRead()).toEqual(trpcBuckets);
    expect(getUsageLimits).not.toHaveBeenCalled();
  });

  it('lets both through when the usage-limits row disables it', async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
      key: USAGE_LIMITS_KEY,
      value: { version: 1, limits: { [ID]: { disabled: true } } },
    } as never);

    await expect(caller().getUsageLimits()).resolves.toEqual({ limits: [] });
    expect((await call()).status).toBe(200);
    expect(getUsageLimits).toHaveBeenCalledTimes(2);
    // Off means off: neither caller reads the bucket.
    expect(hGet).not.toHaveBeenCalled();
  });
});
