import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { appCollaboratorsRouter } from '../app-collaborators.router';

const USER = 42;
const LISTING = 'apl_x';

function ctx(impersonatedBy: number | null = null) {
  return {
    acceptableOrigin: true,
    // A moderator clears the developer and author gates without a flag fake.
    user: { id: USER, isModerator: true, onboarding: 0xffff, muted: false } as never,
    impersonatedBy,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: {} as never,
    track: undefined,
  };
}
const caller = (impersonatedBy: number | null = null) =>
  appCollaboratorsRouter.createCaller(ctx(impersonatedBy) as never);

const COLLABORATORS = "App collaborators can't be changed while impersonating";
const TRANSFER = "App ownership can't be transferred while impersonating";

describe.each([
  {
    name: 'invite',
    message: COLLABORATORS,
    call: (c: ReturnType<typeof caller>) => c.invite({ appListingId: LISTING, targetUserId: 7 }),
    firstRead: () => dbMock.dbRead.appListing.findUnique,
  },
  {
    name: 'respondToInvite',
    message: COLLABORATORS,
    call: (c: ReturnType<typeof caller>) =>
      c.respondToInvite({ appListingId: LISTING, accept: false }),
    firstRead: () => dbMock.dbRead.appListing.findUnique,
  },
  {
    name: 'remove',
    message: COLLABORATORS,
    call: (c: ReturnType<typeof caller>) => c.remove({ appListingId: LISTING, targetUserId: 7 }),
    firstRead: () => dbMock.dbRead.appListing.findUnique,
  },
  {
    name: 'leave',
    message: COLLABORATORS,
    call: (c: ReturnType<typeof caller>) => c.leave({ appListingId: LISTING }),
    firstRead: () => dbMock.dbRead.appListing.findUnique,
  },
  {
    name: 'setDisplayed',
    message: COLLABORATORS,
    call: (c: ReturnType<typeof caller>) =>
      c.setDisplayed({ appListingId: LISTING, displayed: false }),
    firstRead: () => dbMock.dbRead.appListing.findUnique,
  },
  {
    // Neutral wording: the recipient declines through this proc too, where "transferred" misleads.
    name: 'cancelTransfer',
    message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
    call: (c: ReturnType<typeof caller>) => c.cancelTransfer({ transferId: 'tr_1' }),
    firstRead: () => dbMock.dbWrite.appOwnershipTransfer.findUnique,
  },
  {
    name: 'initiateTransfer',
    message: TRANSFER,
    call: (c: ReturnType<typeof caller>) =>
      c.initiateTransfer({ appListingId: LISTING, toUserId: 7 }),
    firstRead: () => dbMock.dbRead.appListing.findUnique,
  },
  {
    name: 'acceptTransfer',
    message: TRANSFER,
    call: (c: ReturnType<typeof caller>) => c.acceptTransfer({ transferId: 'tr_1' }),
    firstRead: () => dbMock.dbWrite.appDeveloperTermsAcceptance.findUnique,
  },
])('appCollaborators.$name', ({ message, call, firstRead }) => {
  beforeEach(() => {
    (firstRead() as unknown as { mockClear: () => void }).mockClear();
  });

  it('refuses an impersonated session before it reads anything', async () => {
    await expect(call(caller(5))).rejects.toMatchObject({ code: 'FORBIDDEN', message });
    expect(firstRead()).not.toHaveBeenCalled();
  });

  it('control: the same call on the user’s own session goes on to read', async () => {
    const error = await call(caller()).catch((e: unknown) => e);
    expect((error as { message?: string } | undefined)?.message).not.toBe(message);
    expect(firstRead()).toHaveBeenCalled();
  });
});
