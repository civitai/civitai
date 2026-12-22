import { describe, expect, it } from 'vitest';
import { RESTRICTED_ACCOUNT_MESSAGE } from '~/server/common/content-restriction';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// A muted owner cannot rescan their failed upload, as they cannot upload one.

const { imageRouter } = await import('../image.router');

const owner = {
  id: 10,
  isModerator: false,
  tier: 'free',
  username: 'owner',
  onboarding: 0x1f,
  emailVerified: new Date('2024-01-01'),
  muted: true,
  mutedAt: new Date('2024-01-02'),
  bannedAt: null,
  deletedAt: null,
};

describe('image.rescanOwnScanFailure', () => {
  it('refuses a muted owner', async () => {
    const caller = imageRouter.createCaller({
      user: owner,
      acceptableOrigin: true,
      tokenScope: TokenScope.Full,
      apiKeyId: null,
      req: { headers: {} },
      res: { setHeader: () => undefined },
      cache: { edgeTTL: 0 },
      features: {},
      track: undefined,
    } as never);

    await expect(caller.rescanOwnScanFailure({ id: 40 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: RESTRICTED_ACCOUNT_MESSAGE,
    });
  });
});
