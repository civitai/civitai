import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { appCollaboratorsRouter } from '../app-collaborators.router';

/**
 * A third-party app's OAuth token acts as an App Blocks author only when it carries
 * AppBlocksSubmit, which `Full` does not hold. These procedures carry no scope annotation, so a
 * token also needs every Full bit, which the civitai-cli token does not hold.
 */

const USER = 42;
const LISTING = 'apl_x';

const session = {
  acceptableOrigin: true,
  // A moderator clears the developer and author gates without a flag fake.
  user: { id: USER, isModerator: true, onboarding: 0xffff, muted: false } as never,
  impersonatedBy: null,
  apiKeyId: null,
  tokenScope: TokenScope.Full,
  req: { headers: {} } as never,
  res: { setHeader: () => undefined } as never,
  cache: { edgeTTL: 0 },
  features: {} as never,
  track: undefined,
};
const oauth = (tokenScope: bigint) => ({
  ...session,
  apiKeyId: 5,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'third-party-app' },
  tokenScope,
});
const fullPersonalKey = {
  ...session,
  apiKeyId: 9,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 9 },
};
const caller = (ctx: unknown) => appCollaboratorsRouter.createCaller(ctx as never);

describe.each([
  {
    name: 'initiateTransfer',
    call: (c: ReturnType<typeof caller>) =>
      c.initiateTransfer({ appListingId: LISTING, toUserId: 7 }),
  },
  {
    name: 'getAppEarnings',
    call: (c: ReturnType<typeof caller>) => c.getAppEarnings({ appListingId: LISTING }),
  },
])('appCollaborators.$name', ({ call }) => {
  const firstRead = () => dbMock.dbRead.appListing.findUnique;
  beforeEach(() => {
    firstRead().mockClear();
  });

  it('refuses a Full OAuth token before it reads anything', async () => {
    await expect(call(caller(oauth(TokenScope.Full)))).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('Apps submit permission'),
    });
    expect(firstRead()).not.toHaveBeenCalled();
  });

  it.each([
    ['a session', session],
    ['a full personal key', fullPersonalKey],
    [
      'a Full OAuth token with AppBlocksSubmit',
      oauth(TokenScope.Full | TokenScope.AppBlocksSubmit),
    ],
  ])('lets %s go on to read', async (_label, ctx) => {
    const error = await call(caller(ctx)).catch((e: unknown) => e);
    expect((error as { message?: string } | undefined)?.message ?? '').not.toContain(
      'Apps submit permission'
    );
    expect(firstRead()).toHaveBeenCalled();
  });
});
