import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * The destination currency is the payout colour, so it must come from the
 * request's domain on both legs (one currency per domain, #3921). Assert on the
 * body sent to the Buzz service: a wrong-but-valid colour (e.g. hard-coded
 * yellow) is otherwise accepted. Everything above the network is real (router,
 * buzz service, buzz client); only `fetch` and the database are faked.
 */

import { comicsRouter } from '~/server/routers/comics.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { Availability, ComicChapterStatus } from '~/shared/utils/prisma/enums';

const BUYER = 111;
const CREATOR = 222;
const CHAPTER_ID = 333;
const PRICE = 500;

const CHARGE_RESPONSE = {
  transactionIds: [{ transactionId: 'tx-1', accountType: 'user', amount: PRICE }],
  totalAmount: PRICE,
  transactionCount: 1,
};

const chapter = {
  id: CHAPTER_ID,
  name: 'Chapter One',
  availability: Availability.EarlyAccess,
  earlyAccessConfig: { buzzPrice: PRICE, timeframe: 3 },
  earlyAccessEndsAt: new Date(Date.now() + 86_400_000),
  status: ComicChapterStatus.Published,
  project: { id: 9, name: 'A Comic', userId: CREATOR },
};

const fetchMock = vi.fn();

/** The JSON body of the one request made to the Buzz service's multi-transaction endpoint. */
const chargeBody = () => {
  const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/multi-transactions'));
  return call ? JSON.parse(call[1].body as string) : undefined;
};

// `canViewNsfw` stays constant so a derivation keyed on it fails: it also requires a
// non-restricted region, so it is not equivalent to `isGreen` (a restricted-region buyer
// on the mature domain is !isGreen && !canViewNsfw).
const callerOn = (isGreen: boolean) =>
  comicsRouter.createCaller({
    user: { id: BUYER, isModerator: false },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    // `trpcFlagGuardPerRequest` makes the flag guard read `ctx.features` instead of Flipt.
    features: { isGreen, comicCreator: true, canViewNsfw: true, trpcFlagGuardPerRequest: true },
  } as never);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ({ ok: true, json: async () => CHARGE_RESPONSE }));
  dbMock.dbRead.comicChapter.findUnique.mockResolvedValue(chapter);
  dbMock.dbRead.$queryRaw.mockResolvedValue([
    { entityId: CHAPTER_ID, userId: CREATOR, availability: Availability.EarlyAccess },
  ]);
  dbMock.dbWrite.entityAccess.create.mockReset().mockResolvedValue({});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('comics router — early access moves ONE currency, the domain’s', () => {
  it.each([
    // [domain, spend type, the Buzz API's name for the receiving account]
    ['green', 'green', 'Green', true],
    ['mature', 'yellow', 'User', false],
  ] as const)(
    'charges and pays a %s-domain purchase in %s Buzz',
    async (_, expected, wire, isGreen) => {
      await expect(
        callerOn(isGreen).purchaseChapterAccess({ chapterId: CHAPTER_ID })
      ).resolves.toEqual({ success: true });

      expect(chargeBody()).toMatchObject({
        fromAccountId: BUYER,
        toAccountId: CREATOR,
        amount: PRICE,
        fromAccountTypes: [expected],
        toAccountType: wire,
      });
      // A charge that rolled back looks identical to one that stuck unless the
      // grant is pinned too.
      expect(dbMock.dbWrite.entityAccess.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ accessToId: CHAPTER_ID, accessorId: BUYER }),
        })
      );
    }
  );

  // A zero-transaction charge must not grant access: the buyer would read it as bought while the creator is unpaid.
  it('refuses, and grants nothing, when the charge moves no money', async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ ...CHARGE_RESPONSE, transactionCount: 0 }),
    }));

    await expect(callerOn(true).purchaseChapterAccess({ chapterId: CHAPTER_ID })).rejects.toThrow(
      'Failed to create Buzz transaction.'
    );
    expect(chargeBody()).toBeDefined();
    expect(dbMock.dbWrite.entityAccess.create).not.toHaveBeenCalled();
  });

  // The charge succeeded but the grant failed: the buyer must be refunded, by the
  // charge's own prefix, or they pay for access they never got.
  it('refunds the charge when the access grant fails', async () => {
    dbMock.dbWrite.entityAccess.create.mockReset().mockRejectedValue(new Error('db down'));

    await expect(callerOn(true).purchaseChapterAccess({ chapterId: CHAPTER_ID })).rejects.toThrow();

    const refund = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/multi-transactions/refund')
    );
    expect(refund).toBeDefined();
    expect(JSON.parse(refund![1].body as string).externalTransactionIdPrefix).toBe(
      chargeBody().externalTransactionIdPrefix
    );
  });

  // The input schema is `z.object({ chapterId })`, so unknown keys are stripped
  // — but that is a property of a file this one does not own, and a widened
  // schema would let a buyer name the currency their creator is paid in.
  it('ignores a client-supplied currency on a green request', async () => {
    await callerOn(true).purchaseChapterAccess({
      chapterId: CHAPTER_ID,
      spendType: 'yellow',
      toAccountType: 'yellow',
      fromAccountTypes: ['yellow'],
    } as never);

    expect(chargeBody()).toMatchObject({ fromAccountTypes: ['green'], toAccountType: 'Green' });
  });
});
