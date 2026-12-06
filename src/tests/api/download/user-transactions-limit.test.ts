import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BuzzService from '~/server/services/buzz.service';
import type * as FeatureFlags from '~/server/services/feature-flags.service';

/** The hourly export budget of `/api/download/user-transactions`, asked through the probe. */

const { mockCountRows, mockFlags } = vi.hoisted(() => ({
  mockCountRows: vi.fn(),
  mockFlags: vi.fn(),
}));

vi.mock('~/server/services/buzz.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzService>()),
  countTransactionRows: mockCountRows,
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlags>()),
  getFeatureFlagsAsync: mockFlags,
}));
vi.mock('@civitai/next-axiom', () => ({
  withAxiom:
    (h: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      h(...args),
}));
vi.mock('~/server/auth/get-server-auth-session', () => ({ getServerAuthSession: vi.fn() }));
vi.mock('~/server/prom/http-errors', () => ({ instrumentApiResponse: vi.fn() }));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { getServerAuthSession } from '~/server/auth/get-server-auth-session';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';
import { createRealApiPair } from '~/server/utils/__tests__/real-api-response';
import handler from '~/pages/api/download/user-transactions';

const CALLER = 101;

async function probe() {
  vi.mocked(getServerAuthSession).mockResolvedValue({ user: { id: CALLER } } as never);
  const { req, res, header } = createRealApiPair({
    url: '/api/download/user-transactions',
    query: {
      accountTypes: 'yellow',
      start: '2026-01-01',
      end: '2026-02-01',
      probe: '1',
    },
  });
  let body: Record<string, unknown> | undefined;
  const json = res.json.bind(res);
  res.json = ((b: unknown) => {
    body = b as Record<string, unknown>;
    return json(b);
  }) as typeof res.json;
  await (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return { statusCode: res.statusCode, body, header };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUsageLimitConfigCache();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
  mockFlags.mockResolvedValue({ buzzTransactionExport: true });
  // 11 budget units, on top of 50 already spent this hour, with 1200s of the window left.
  mockCountRows.mockResolvedValue(11 * 25_000);
  redisMock.redis.get.mockResolvedValue('50');
  redisMock.redis.ttl.mockResolvedValue(1200);
});

describe('GET /api/download/user-transactions budget', () => {
  it('refuses past the hourly budget with a 429 naming the limit and its counts', async () => {
    const { statusCode, header, body } = await probe();
    expect(statusCode).toBe(429);
    expect(header('Retry-After')).toBe('1200');
    expect(body).toMatchObject({
      error: expect.stringContaining('exported a lot of history'),
      rateLimit: {
        id: 'account.transaction-exports',
        limit: 60,
        used: 50,
        windowSeconds: 3600,
        retryAfterSeconds: 1200,
      },
    });
  });

  it('reads the budget from the usage-limits row', async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
      value: { version: 1, limits: { 'account.transaction-exports': { base: 100 } } },
    } as never);
    const { statusCode, body } = await probe();
    expect(statusCode).toBe(200);
    expect(body).toEqual({ ok: true, rows: 11 * 25_000 });
  });
});
