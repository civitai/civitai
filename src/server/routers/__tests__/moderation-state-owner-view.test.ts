import { describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/db.mock';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * A user's own appeals and removals go to their session or full-access key only: a key scoped to
 * the procedure (UserRead) is refused before any read, as `image.getMyImages` is. Policy:
 * civitai/civitai#11015.
 */

const { reportRouter } = await import('~/server/routers/report.router');
const { OWNER_VIEW_REQUIRED } = await import('~/server/middleware.trpc');
const { creatorJourneyRouter } = await import('~/server/routers/creator-journey.router');

const USER = {
  id: 41,
  onboarding: OnboardingSteps.Buzz,
  emailVerified: new Date('2026-01-01'),
  bannedAt: null,
  deletedAt: null,
  muted: false,
  isModerator: false,
};
const SCOPED_KEY = {
  tokenScope: TokenScope.UserRead | TokenScope.SocialWrite,
  apiKeyId: 5,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 5 },
};

function ctx(credential: Record<string, unknown> = {}) {
  return {
    user: USER,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    features: { creatorJourney: true, siteAppealForm: true, trpcFlagGuardPerRequest: true },
    track: { action: vi.fn(async () => undefined) },
    ip: '127.0.0.1',
    cache: {},
    req: { headers: {} },
    res: { setHeader: () => undefined },
    ...credential,
  } as never;
}

type Ctx = ReturnType<typeof ctx>;
const READS: Record<string, (c: Ctx) => Promise<unknown>> = {
  'report.getRecentAppeals': (c) => reportRouter.createCaller(c).getRecentAppeals({}),
  'report.getAppealDetails': (c) => reportRouter.createCaller(c).getAppealDetails({ id: 1 }),
  'report.getLatestAppeal': (c) =>
    reportRouter.createCaller(c).getLatestAppeal({ entityId: 1, entityType: 'Image' }),
  'report.getLockReviewState': (c) => reportRouter.createCaller(c).getLockReviewState({ id: 1 }),
  'report.getSiteAppealState': (c) => reportRouter.createCaller(c).getSiteAppealState(),
  'report.submitSiteAppeal': (c) =>
    reportRouter.createCaller(c).submitSiteAppeal({ message: 'x'.repeat(40) } as never),
  'report.createAppeal': (c) =>
    reportRouter
      .createCaller(c)
      .createAppeal({ entityId: 1, entityType: 'Image', message: 'x'.repeat(40) } as never),
  'creatorJourney.getMyRemovedImages': (c) =>
    creatorJourneyRouter.createCaller(c).getMyRemovedImages(),
};

// The owner-view refusal, told apart from any other FORBIDDEN (a feature flag's, say).
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'served',
    (e: { code?: string; message?: string }) =>
      e?.code === 'FORBIDDEN' && e.message === OWNER_VIEW_REQUIRED ? 'refused' : 'other'
  );

describe.each(Object.keys(READS))('%s', (name) => {
  it("is FORBIDDEN on the user's scoped key", async () => {
    expect(await outcome(READS[name](ctx(SCOPED_KEY)))).toBe('refused');
  });

  it('control: a session gets past the gate', async () => {
    expect(await outcome(READS[name](ctx()))).not.toBe('refused');
  });
});
