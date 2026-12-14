import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { appCollaboratorsRouter } from '../app-collaborators.router';

/**
 * Only a session or the `civitai login` token (the first-party `civitai-cli` client, carrying
 * AppBlocksSubmit) acts as an App Blocks author: a personal API key is refused at any scope, Full
 * included, and so is any other app's token, AppBlocksSubmit or not. These procedures carry no
 * scope annotation, so a token also needs every Full bit, which the real civitai-cli token does not
 * hold; the civitai-cli fixture below carries them to reach the author gate.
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
const cliToken = (tokenScope: bigint) => ({
  ...oauth(tokenScope),
  subject: { type: 'oauth', id: 'civitai-cli' },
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

  it.each([
    ['a Full OAuth token', oauth(TokenScope.Full), 'App Blocks author actions need'],
    [
      "another app's Full OAuth token with AppBlocksSubmit",
      oauth(TokenScope.Full | TokenScope.AppBlocksSubmit),
      'App Blocks author actions need',
    ],
    ['a full personal key', fullPersonalKey, "Personal API keys can't submit or manage apps"],
  ])('refuses %s before it reads anything', async (_label, ctx, message) => {
    await expect(call(caller(ctx))).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining(message),
    });
    expect(firstRead()).not.toHaveBeenCalled();
  });

  it.each([
    ['a session', session],
    ['a civitai-cli token', cliToken(TokenScope.Full | TokenScope.AppBlocksSubmit)],
  ])('lets %s go on to read', async (_label, ctx) => {
    const error = await call(caller(ctx)).catch((e: unknown) => e);
    expect((error as { message?: string } | undefined)?.message ?? '').not.toMatch(
      /App Blocks author actions need|Personal API keys/
    );
    expect(firstRead()).toHaveBeenCalled();
  });
});
