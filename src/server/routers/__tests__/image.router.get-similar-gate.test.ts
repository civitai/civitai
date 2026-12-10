import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// The image page's Similar tab is behind the sidebar flag and, until the search owner signs off on
// its load, moderators only. Both refusals come before any read: the search's first act is a
// database read, so no read means the refusal came first.

const { imageRouter } = await import('~/server/routers/image.router');
const { createCallerFactory } = await import('~/server/trpc');
const createCaller = createCallerFactory(imageRouter);

const USER = { id: 31, onboarding: OnboardingSteps.Buzz, bannedAt: null, muted: false };

function ctx(over: { isModerator?: boolean; flag?: boolean } = {}) {
  return {
    user: { ...USER, isModerator: over.isModerator ?? false },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    // The guard reads the request's own flags.
    features: { trpcFlagGuardPerRequest: true, imageDetailSidebarV2: over.flag ?? true },
    track: { action: async () => undefined },
    ip: '127.0.0.1',
    cache: {},
    req: { headers: {} },
    res: undefined,
  } as never;
}

const similar = (c: ReturnType<typeof createCaller>) => c.getSimilar({ imageId: 7 });
const reads = () =>
  dbMock.dbRead.$queryRaw.mock.calls.length + dbMock.dbRead.image.findMany.mock.calls.length;

beforeEach(() => {
  dbMock.dbRead.$queryRaw.mockClear();
  dbMock.dbRead.image.findMany.mockClear();
});

describe('image.getSimilar gate', () => {
  it('refuses while the sidebar flag is off, even for a moderator', async () => {
    await expect(
      similar(createCaller(ctx({ flag: false, isModerator: true })))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(reads()).toBe(0);
  });

  it('refuses a viewer who is not a moderator, with the flag on', async () => {
    await expect(similar(createCaller(ctx({ isModerator: false })))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(reads()).toBe(0);
  });
});
