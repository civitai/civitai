import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// A paid minor-flag review spends the owner's Buzz (civitai/civitai#11995), so the procedure refuses
// before reaching the service: while the feature is off, while a moderator impersonates the owner,
// and for an API key scoped to less than full access. The service's first act is a read on
// dbWrite, so no read means the refusal came first.

const { imageRouter } = await import('~/server/routers/image.router');
const { createCallerFactory } = await import('~/server/trpc');
const createCaller = createCallerFactory(imageRouter);

const USER = {
  id: 31,
  onboarding: OnboardingSteps.Buzz,
  emailVerified: new Date('2026-01-01'),
  bannedAt: null,
  muted: false,
};

function ctx(over: Record<string, unknown> = {}) {
  return {
    user: USER,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { paidMinorReviewRequests: true },
    track: { action: async () => undefined },
    ip: '127.0.0.1',
    cache: {},
    req: undefined,
    res: undefined,
    ...over,
  } as never;
}

const request = (c: ReturnType<typeof createCaller>) =>
  c.requestPaidMinorReview({ id: 7, idempotencyKey: '00000000-0000-4000-8000-000000000001' });

beforeEach(() => {
  dbMock.dbWrite.$queryRaw.mockReset();
});

describe('image.requestPaidMinorReview refuses before the service', () => {
  it('while the feature is off', async () => {
    await expect(
      request(createCaller(ctx({ features: { paidMinorReviewRequests: false } })))
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
  });

  it('while a moderator impersonates the owner', async () => {
    await expect(request(createCaller(ctx({ impersonatedBy: 5 })))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
  });

  it('for an API key scoped to less than full access', async () => {
    const scoped = {
      apiKeyId: 1,
      apiKeyType: 'User',
      subject: { type: 'apiKey', id: 1 },
      tokenScope: TokenScope.MediaWrite | TokenScope.MediaRead,
    };
    await expect(request(createCaller(ctx(scoped)))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
  });

  it('reaches the service for the owner on a session with the feature on', async () => {
    await request(createCaller(ctx())).catch(() => undefined);
    expect(dbMock.dbWrite.$queryRaw).toHaveBeenCalled();
  });
});
