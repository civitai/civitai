import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';
import { OnboardingSteps } from '~/server/common/enums';
import { modelRouter } from '~/server/routers/model.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// getModels applies no browsing-level filter and selects the stored name; nothing in the app calls
// this procedure, so it is moderator-only.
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

describe('model.findResourcesToAssociate access (moderator-only)', () => {
  it('refuses a signed-in non-moderator', async () => {
    await expect(
      modelRouter.createCaller(ctx(member)).findResourcesToAssociate({ query: 'style' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses a page larger than 100', async () => {
    await expect(
      modelRouter
        .createCaller(ctx({ ...member, isModerator: true }))
        .findResourcesToAssociate({ query: 'style', limit: 101 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
