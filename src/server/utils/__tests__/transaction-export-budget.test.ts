import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { resetUsageLimitConfigCache } from '~/server/services/usage-limit-config.service';
import { takeExportBudget } from '~/server/utils/transaction-export-budget';

/** The Buzz transaction export's hourly budget: 50 units spent, 1200s of the window left. */

const USER = 101;

beforeEach(() => {
  vi.clearAllMocks();
  resetUsageLimitConfigCache();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
  redisMock.redis.get.mockResolvedValue('50');
  redisMock.redis.ttl.mockResolvedValue(1200);
  redisMock.redis.incrBy.mockResolvedValue(61);
});

describe('takeExportBudget', () => {
  it.each([true, false])(
    'refuses past the budget (probe %s), naming the limit and its counts',
    async (probe) => {
      expect(await takeExportBudget(USER, 11, { probe })).toMatchObject({
        id: 'account.transaction-exports',
        limit: 60,
        used: 50,
        windowSeconds: 3600,
        retryAfterSeconds: 1200,
      });
      // Checked before it is charged: a refused export spends nothing.
      expect(redisMock.redis.incrBy).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'lets the export through when the counter cannot be read (probe %s)',
    async (probe) => {
      // Deliberate: a read-only export of the caller's own data fails open.
      redisMock.redis.get.mockRejectedValue(new Error('down'));
      redisMock.redis.incrBy.mockRejectedValue(new Error('down'));
      expect(await takeExportBudget(USER, 11, { probe })).toBeUndefined();
    }
  );

  it('reads the budget from the usage-limits row', async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
      value: { version: 1, limits: { 'account.transaction-exports': { base: 100 } } },
    } as never);
    expect(await takeExportBudget(USER, 11, { probe: true })).toBeUndefined();
    expect(await takeExportBudget(USER, 11, { probe: false })).toBeUndefined();
    expect(redisMock.redis.incrBy).toHaveBeenCalledWith(expect.any(String), 11);
  });
});
