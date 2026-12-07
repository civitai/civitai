import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The Tipalti procedures take a user id. The payment-configuration grant is not enough to act on
 * someone else's account: only that user or a moderator may (the moderator profile menu passes the
 * profile owner's id).
 */

vi.stubEnv('NEXTAUTH_SECRET', 'test-secret');

const { userRouter } = await import('~/server/routers/user.router');

const SELF = 42;
const OTHER = 43;
const caller = (isModerator: boolean) =>
  userRouter.createCaller({
    acceptableOrigin: true,
    user: {
      id: SELF,
      isModerator,
      tier: 'free',
      username: 'u',
      muted: false,
      onboarding: 0xff,
    },
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { trpcFlagGuardPerRequest: true, userPaymentConfiguration: true },
    track: { userActivity: vi.fn() },
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.userPaymentConfiguration.findUnique.mockResolvedValue({
    tipaltiAccountId: 'acct',
  } as never);
});

describe('user.getTipaltiStatus ownership', () => {
  it("refuses a non-moderator reading another user's status", async () => {
    await expect(caller(false).getTipaltiStatus({ id: OTHER })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: "You can't manage another user's payment settings.",
    });
    expect(dbMock.dbRead.userPaymentConfiguration.findUnique).not.toHaveBeenCalled();
  });

  it('reads the caller’s own status', async () => {
    await expect(caller(false).getTipaltiStatus({ id: SELF })).resolves.toEqual({ enabled: true });
  });

  it("lets a moderator read another user's status", async () => {
    await expect(caller(true).getTipaltiStatus({ id: OTHER })).resolves.toEqual({ enabled: true });
    expect(dbMock.dbRead.userPaymentConfiguration.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: OTHER } })
    );
  });
});

describe('user.enableTipalti ownership', () => {
  it("refuses a non-moderator enabling another user's account before any write", async () => {
    await expect(caller(false).enableTipalti({ id: OTHER })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: "You can't manage another user's payment settings.",
    });
    expect(dbMock.dbWrite.userPaymentConfiguration.upsert).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.userPaymentConfiguration.create).not.toHaveBeenCalled();
  });
});
