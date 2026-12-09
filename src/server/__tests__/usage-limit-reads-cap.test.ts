import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EndpointHelpers from '~/server/utils/endpoint-helpers';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type { SessionUser } from '~/types/session';

/**
 * `account.usage-limit-reads` caps `user.getUsageLimits` and `GET /api/v1/me/limits` together, in
 * one bucket, and the `usage-limits` row can switch it off. Both callers run against a bucket
 * that already holds the full minute's attempts.
 */

// claimRateLimitAttempt admits everything under isTest, so the brake case would pass without it.
vi.mock('~/env/other', () => ({ isDev: false, isProd: true, isTest: false, isPreview: false }));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
const { getUsageLimits } = vi.hoisted(() => ({
  getUsageLimits: vi.fn(async () => ({ limits: [] as unknown[] })),
}));
vi.mock('~/server/services/usage-limits.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getUsageLimits,
}));
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof EndpointHelpers>()),
  AuthedEndpoint: (handler: unknown) => handler,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { userRouter } from '~/server/routers/user.router';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';
import { USAGE_LIMITS_KEY } from '~/shared/constants/usage-limits';

const restHandler = (await import('~/pages/api/v1/me/limits')).default as unknown as (
  req: NextApiRequest,
  res: NextApiResponse,
  user: SessionUser
) => Promise<void>;

const ID = 'account.usage-limit-reads';
const CAP = 60;
const USER = {
  id: 990000001,
  tier: 'free',
  username: 'u',
  muted: false,
  onboarding: 0xff,
  isModerator: false,
  createdAt: new Date(2020, 0, 1),
} as unknown as SessionUser;
const REQ = { method: 'GET', headers: {}, socket: {}, query: {}, context: {} };

const hGet = redisMock.redis.packed.hGet;
const findKeyValue = dbMock.dbRead.keyValue.findUnique;

const caller = () =>
  userRouter.createCaller({
    acceptableOrigin: true,
    user: USER,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: REQ,
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: {},
    track: { userActivity: vi.fn() },
  } as never);

async function rest() {
  const out = { status: 0, body: undefined as unknown, headers: {} as Record<string, string> };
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
  await restHandler(REQ as unknown as NextApiRequest, res, USER);
  return out;
}

/** The bucket each caller read: (cache key, field). */
const bucketsRead = () => hGet.mock.calls.map(([key, field]) => `${key} ${field}`);

beforeEach(() => {
  vi.clearAllMocks();
  resetUsageLimitConfigCache();
  findKeyValue.mockResolvedValue(null as never);
  // A full minute: CAP attempts 10 s ago.
  const at = Date.now() - 10_000;
  hGet.mockResolvedValue(Array.from({ length: CAP }, () => at) as never);
});

describe('account.usage-limit-reads', () => {
  it('refuses both callers past the cap, from one bucket, with the limit named', async () => {
    const trpcError = await caller()
      .getUsageLimits()
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(rateLimitMetaOf(trpcError)).toMatchObject({ id: ID, limit: CAP, used: CAP });
    const trpcBucket = bucketsRead();

    hGet.mockClear();
    const res = await rest();
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ rateLimit: { id: ID, limit: CAP } });
    expect(res.headers['retry-after']).toBe(
      String((res.body as { rateLimit: { retryAfterSeconds: number } }).rateLimit.retryAfterSeconds)
    );
    expect(bucketsRead()).toEqual(trpcBucket);
    expect(getUsageLimits).not.toHaveBeenCalled();
  });

  it('lets both through when the usage-limits row disables it', async () => {
    findKeyValue.mockResolvedValue({
      key: USAGE_LIMITS_KEY,
      value: { version: 1, limits: { [ID]: { disabled: true } } },
    } as never);

    await expect(caller().getUsageLimits()).resolves.toEqual({ limits: [] });
    expect((await rest()).status).toBe(200);
    expect(getUsageLimits).toHaveBeenCalledTimes(2);
  });
});
