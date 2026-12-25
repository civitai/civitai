import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as KeyGenerator from '~/server/utils/key-generator';
import type * as FliptClient from '~/server/flipt/client';

vi.mock('~/server/utils/key-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof KeyGenerator>()),
  generateSecretHash: (key: string) => key,
}));
vi.mock('~/server/auth/session-client', async () => ({
  sessionClient: {
    ...(await import('~/__tests__/mocks/session-client')).byIdReads(
      vi.fn(async (id: number) => ({ id, bannedAt: null }))
    ),
  },
}));

const defaultCapOn = vi.hoisted(() => ({ value: false }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    isFlipt: async (flag: string) =>
      flag === actual.FLIPT_FEATURE_FLAGS.OAUTH_DEFAULT_CAP && defaultCapOn.value,
  };
});

const { getSessionFromBearerToken } = await import('~/server/auth/bearer-token');
const { setUsageLimitConfigForTests, resetUsageLimitConfigCache } = await import(
  '~/server/services/usage-limit-config.service'
);
const { defaultUsageLimitConfig } = await import('~/shared/constants/usage-limits');

const row = (type: string) => ({
  id: 77,
  userId: 5,
  tokenScope: 1,
  lastUsedAt: new Date(),
  buzzLimit: null,
  clientId: null,
  type,
});

beforeEach(() => {
  dbMock.dbWrite.apiKey.findFirst.mockReset();
});

describe('getSessionFromBearerToken key type', () => {
  it.each(['User', 'System'])('reports the stored %s type', async (type) => {
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(row(type));
    const result = await getSessionFromBearerToken('k');
    expect(result?.apiKeyType).toBe(type);
    expect(dbMock.dbWrite.apiKey.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ type: true }) })
    );
  });
});

describe('getSessionFromBearerToken, an OAuth token whose consent sets no limit', () => {
  const oauthRow = { ...row('Access'), clientId: 'app_x' };
  beforeEach(() => {
    setUsageLimitConfigForTests(defaultUsageLimitConfig);
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(oauthRow);
    dbMock.dbRead.oauthConsent.findUnique.mockResolvedValue({ buzzLimit: null });
  });
  afterEach(() => {
    defaultCapOn.value = false;
    resetUsageLimitConfigCache();
  });

  it('with oauth-default-cap on, carries the plan default and says it is the default', async () => {
    defaultCapOn.value = true;
    const result = await getSessionFromBearerToken('k');
    expect(result).toMatchObject({
      buzzLimit: [{ type: 'sliding', limit: 50_000, window: 'day', unit: 1 }],
      buzzLimitSource: 'default',
    });
  });

  it('control: with it off, carries no limit', async () => {
    const result = await getSessionFromBearerToken('k');
    expect(result).toMatchObject({ buzzLimit: null });
  });
});
