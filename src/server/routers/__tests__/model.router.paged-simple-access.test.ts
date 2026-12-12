import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';
import { OnboardingSteps } from '~/server/common/enums';
import { modelRouter } from '~/server/routers/model.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// getModels applies no browsing-level filter and selects the stored name, so the list is
// for the moderator models page only.
const ctx = (user: object | null) =>
  ({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: {},
    cache: { canCache: true, skip: false },
    req: { headers: { host: 'civitai.com' }, query: {} },
  } as never);

const member = { id: 41, isModerator: false, muted: false, onboarding: OnboardingSteps.Buzz };

describe('model.getAllPagedSimple access (moderator-only, #12445)', () => {
  it('refuses a signed-out caller', async () => {
    await expect(
      modelRouter.createCaller(ctx(null)).getAllPagedSimple({ limit: 10 })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses a signed-in non-moderator', async () => {
    await expect(
      modelRouter.createCaller(ctx(member)).getAllPagedSimple({ limit: 10 })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('serves a moderator', async () => {
    await expect(
      modelRouter
        .createCaller(ctx({ ...member, isModerator: true }))
        .getAllPagedSimple({ limit: 10 })
    ).resolves.toMatchObject({ items: [] });
  });
});
