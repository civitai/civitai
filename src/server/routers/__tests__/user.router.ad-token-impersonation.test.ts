import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * An ad token is a user-bound bearer key: a moderator impersonating the user requests none, as API
 * key creation is refused. Keep the refusal ahead of the write.
 */

// The key is hashed with the auth secret, which the package env reads once.
vi.stubEnv('NEXTAUTH_SECRET', 'test-secret');

const { userRouter } = await import('~/server/routers/user.router');

const USER_ID = 42;
const caller = (impersonatedBy?: number) =>
  userRouter.createCaller({
    acceptableOrigin: true,
    user: { id: USER_ID, tier: 'free', username: 'u', muted: false, onboarding: 0xff },
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: {},
    track: { userActivity: vi.fn() },
    ...(impersonatedBy != null && { impersonatedBy }),
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.adToken.create.mockResolvedValue({} as never);
});

describe('user.requestAdToken while impersonating', () => {
  it('refuses and mints nothing', async () => {
    await expect(caller(5).requestAdToken()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: "Ad tokens can't be requested while impersonating",
    });
    expect(dbMock.dbWrite.adToken.create).not.toHaveBeenCalled();
  });

  it('still mints one on the user’s own session', async () => {
    await caller().requestAdToken();
    expect(dbMock.dbWrite.adToken.create).toHaveBeenCalledTimes(1);
  });
});
