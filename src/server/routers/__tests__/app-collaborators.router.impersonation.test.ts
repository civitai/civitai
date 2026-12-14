import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';

const { brake } = vi.hoisted(() => ({ brake: vi.fn(async (): Promise<boolean | null> => true) }));
vi.mock('~/server/flipt/client', async (orig) => ({
  ...(await orig<object>()),
  readFliptBoolean: brake,
}));
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { appCollaboratorsRouter } from '../app-collaborators.router';
import { appListingsRouter } from '../app-listings.router';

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

describe('owner actions while a moderator acts as a staff account', () => {
  const MOD = 5;
  const sCtx = (over: Record<string, unknown> = {}) => ({
    ...ctx(MOD),
    impExp: Date.now() + 30 * 60_000,
    impId: 'imp-1',
    ...over,
  });
  const collaborators = (over?: Record<string, unknown>) =>
    appCollaboratorsRouter.createCaller(sCtx(over) as never);
  const listings = (over?: Record<string, unknown>) =>
    appListingsRouter.createCaller(sCtx(over) as never);
  // An onsite listing: its owner is the app's, not the listing row's copy.
  const ownedBy = (owner: number) =>
    ({
      id: LISTING,
      userId: USER,
      slug: 'x',
      kind: 'onsite',
      appBlockId: 'apb_x',
      revisionOfId: null,
      appBlock: { app: { userId: owner } },
      revisionOf: null,
    } as never);
  const audited = () =>
    dbMock.dbWrite.$executeRaw.mock.calls.flatMap((c) => c.slice(1).map(String));

  beforeEach(() => {
    envMock.set({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [USER] });
    brake.mockResolvedValue(true);
    dbMock.dbWrite.appListing.findUnique.mockResolvedValue(ownedBy(USER));
    dbMock.dbWrite.$executeRaw.mockReset();
    dbMock.dbWrite.$executeRaw.mockResolvedValue(1 as never);
    dbMock.dbRead.appListing.findUnique.mockClear();
  });
  afterEach(() => envMock.reset());

  const LISTING_REFUSED = "App listings can't be changed while impersonating";
  // Each verb with the one listing-id key its procedure reads.
  const verbs = [
    {
      verb: 'invite',
      key: 'appListingId',
      message: COLLABORATORS,
      run: (i: object) => collaborators().invite({ targetUserId: 7, ...i } as never),
    },
    {
      verb: 'remove',
      key: 'appListingId',
      message: COLLABORATORS,
      run: (i: object) => collaborators().remove({ targetUserId: 7, ...i } as never),
    },
    {
      verb: 'updateListing',
      key: 'listingId',
      message: LISTING_REFUSED,
      run: (i: object) => listings().updateListing({ patch: {}, ...i } as never),
    },
    {
      verb: 'beginListingRevision',
      key: 'listingId',
      message: LISTING_REFUSED,
      run: (i: object) => listings().beginListingRevision(i as never),
    },
    {
      verb: 'updateRevisionDraft',
      key: 'shadowId',
      message: LISTING_REFUSED,
      run: (i: object) => listings().updateRevisionDraft({ patch: {}, ...i } as never),
    },
    {
      verb: 'submitListingRevision',
      key: 'shadowId',
      message: LISTING_REFUSED,
      run: (i: object) => listings().submitListingRevision(i as never),
    },
  ].map((v) => ({ ...v, call: () => v.run({ [v.key]: LISTING }) }));

  const ID_KEYS = ['appListingId', 'listingId', 'shadowId'];
  const decoys = verbs.flatMap((v) =>
    ID_KEYS.filter((k) => k !== v.key).map((decoyKey) => ({ ...v, decoyKey }))
  );
  it.each(decoys)(
    '$verb: a listing the account owns under $decoyKey does not admit another one',
    async ({ run, key, decoyKey, message }) => {
      const OWNED = 'apl_owned';
      dbMock.dbWrite.appListing.findUnique.mockImplementation((async (args: {
        where: { id: string };
      }) => ownedBy(args.where.id === OWNED ? USER : 999)) as never);
      await expect(run({ [key]: LISTING, [decoyKey]: OWNED })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message,
      });
      expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    }
  );

  // A revision draft has no owner of its own: the gate must read its parent's.
  const shadowOf = (parentOwner: number) =>
    ({
      id: LISTING,
      userId: USER,
      slug: 'rev-1',
      kind: 'onsite',
      appBlockId: null,
      revisionOfId: 'apl_parent',
      appBlock: null,
      revisionOf: {
        id: 'apl_parent',
        slug: 'x',
        userId: USER,
        kind: 'onsite',
        appBlockId: 'apb_x',
        appBlock: { app: { userId: parentOwner } },
      },
    } as never);
  it.each(verbs.filter((v) => v.key === 'shadowId'))(
    '$verb: a draft whose parent the account owns is admitted; another owner is refused',
    async ({ verb, call, message }) => {
      dbMock.dbWrite.appListing.findUnique.mockResolvedValue(shadowOf(USER));
      await call().catch(() => undefined);
      expect(audited()).toContain(`impersonated-owner-action:${verb}`);

      dbMock.dbWrite.$executeRaw.mockClear();
      dbMock.dbWrite.appListing.findUnique.mockResolvedValue(shadowOf(999));
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN', message });
      expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    }
  );

  describe.each(verbs)('$verb', ({ verb, call, message }) => {
    it('on a listing the account owns: audited first, then it runs', async () => {
      const error = await call().catch((e: unknown) => e);
      expect((error as { message?: string } | undefined)?.message).not.toBe(message);
      expect(audited()).toContain(`impersonated-owner-action:${verb}`);
    });

    it('on a listing someone else owns: refused, nothing audited', async () => {
      dbMock.dbWrite.appListing.findUnique.mockResolvedValue(ownedBy(999));
      await expect(call()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message,
      });
      expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    });

    it('an audit row that does not land refuses before the action reads anything', async () => {
      dbMock.dbWrite.$executeRaw.mockResolvedValue(0 as never);
      dbMock.dbRead.appListing.findUnique.mockClear();
      await expect(call()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(dbMock.dbRead.appListing.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['a moderator off the list', () => envMock.set({ STAFF_ACT_AS_MODERATORS: [] })],
      ['an account off the list', () => envMock.set({ STAFF_ACT_AS_ACCOUNTS: [] })],
      ['the brake off', () => brake.mockResolvedValue(false)],
    ])('%s: refused, nothing audited', async (_n, arrange) => {
      arrange();
      await expect(call()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message,
      });
      expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    });
  });

  it('the invite audit names the invitee and the repo access it leads to', async () => {
    await collaborators()
      .invite({ appListingId: LISTING, targetUserId: 7 })
      .catch(() => undefined);
    expect(audited().join(' ')).toMatch(/"targetUserId":"7".*write granted on accept/);
  });

  it('transfer stays refused under a staff session', async () => {
    await expect(
      collaborators().initiateTransfer({ appListingId: LISTING, toUserId: 7 })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: TRANSFER });
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});
