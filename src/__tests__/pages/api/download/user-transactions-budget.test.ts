import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';

/**
 * `/api/download/user-transactions` charges `account.transaction-exports` by rows, driven through
 * the real route so a dropped or mis-priced `takeExportBudget` call fails here.
 */

const { getServerAuthSession, chQuery } = vi.hoisted(() => ({
  getServerAuthSession: vi.fn(),
  chQuery: vi.fn(),
}));
vi.mock('~/server/auth/get-server-auth-session', () => ({ getServerAuthSession }));
vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  clickhouse: { $query: chQuery },
}));

const { default: handler } = await import('~/pages/api/download/user-transactions');

async function call(query: Record<string, string>) {
  const result = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) {
      result.status = code;
      return res;
    },
    json(body: unknown) {
      result.body = body;
      return res;
    },
    send(body: unknown) {
      result.body = body;
      return res;
    },
    setHeader: () => res,
    getHeader: () => undefined,
    end: () => res,
  };
  const req = { method: 'GET', query, headers: {}, cookies: {}, url: '/api/test' };
  await handler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return result;
}

const QUERY = { accountTypes: 'yellow', start: '2026-11-01', end: '2026-11-30' };

/** Each count query answers half the rows, since the route sums two of them. */
function rows(total: number) {
  chQuery.mockResolvedValue([{ count: total / 2 }]);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUsageLimitConfigCache();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
  getServerAuthSession.mockResolvedValue({ user: { id: 101, username: 'exporter' } });
  redisMock.redis.ttl.mockResolvedValue(1200);
});

describe('/api/download/user-transactions export budget', () => {
  it('prices the export by rows: 50,002 rows cost 3 units', async () => {
    rows(50_002);
    redisMock.redis.get.mockResolvedValue('57');
    expect(await call({ ...QUERY, probe: '1' })).toMatchObject({
      status: 200,
      body: { ok: true, rows: 50_002 },
    });

    redisMock.redis.get.mockResolvedValue('58');
    expect(await call({ ...QUERY, probe: '1' })).toMatchObject({
      status: 429,
      body: {
        rateLimit: { id: 'account.transaction-exports', limit: 60, used: 58 },
      },
    });
    // A probe only predicts.
    expect(redisMock.redis.incrBy).not.toHaveBeenCalled();
  });

  it('refuses a real export past the budget without charging it', async () => {
    rows(2);
    redisMock.redis.get.mockResolvedValue('60');
    expect(await call(QUERY)).toMatchObject({
      status: 429,
      body: { rateLimit: { id: 'account.transaction-exports', retryAfterSeconds: 1200 } },
    });
    expect(redisMock.redis.incrBy).not.toHaveBeenCalled();
    expect(chQuery).toHaveBeenCalledTimes(2);
  });
});
