import { describe, expect, it } from 'vitest';
import { appAccessRequestRouter } from '~/server/routers/app-access-request.router';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import { moderatorProcedure, router } from '~/server/trpc';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// Moderator A (id 5) impersonating moderator B (id 42): the session's user is B, a moderator.
const ctx = (impersonatedBy: number | null) =>
  ({
    acceptableOrigin: true,
    user: { id: 42, isModerator: true, onboarding: 0xffff, muted: false },
    impersonatedBy,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: {},
    track: undefined,
  } as never);

const gate = router({ write: moderatorProcedure.mutation(() => 'written') });

describe('moderatorProcedure under impersonation', () => {
  it('refuses an impersonated moderator session before the write runs', async () => {
    await expect(gate.createCaller(ctx(5)).write()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
    });
  });

  it('control: the same moderator signed in directly writes', async () => {
    await expect(gate.createCaller(ctx(null)).write()).resolves.toBe('written');
  });

  it('refuses a real moderator write (appAccessRequest.decide) ahead of its input', async () => {
    await expect(
      appAccessRequestRouter.createCaller(ctx(5)).decide({} as never)
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING });
    const direct = await appAccessRequestRouter
      .createCaller(ctx(null))
      .decide({} as never)
      .catch((e: unknown) => e);
    expect((direct as { code?: string }).code).toBe('BAD_REQUEST');
  });
});
