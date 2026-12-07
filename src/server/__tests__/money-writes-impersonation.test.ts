import { describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import { auctionRouter } from '~/server/routers/auction.router';
import { bountyRouter } from '~/server/routers/bounty.router';
import { bountyEntryRouter } from '~/server/routers/bountyEntry.router';
import { buzzRouter } from '~/server/routers/buzz.router';
import { buzzWithdrawalRequestRouter } from '~/server/routers/buzz-withdrawal-request.router';
import { coinbaseRouter } from '~/server/routers/coinbase.router';
import { cosmeticShopRouter } from '~/server/routers/cosmetic-shop.router';
import { cosmeticRouter } from '~/server/routers/cosmetic.router';
import { creatorProgramRouter } from '~/server/routers/creator-program.router';
import { donationGoalRouter } from '~/server/routers/donation-goal.router';
import { modelVersionRouter } from '~/server/routers/model-version.router';
import { paddleRouter } from '~/server/routers/paddle.router';
import { redeemableCodeRouter } from '~/server/routers/redeemableCode.router';
import { resourceLoadRouter } from '~/server/routers/resource-load.router';
import { stripeRouter } from '~/server/routers/stripe.router';
import { subscriptionsRouter } from '~/server/routers/subscriptions.router';
import { userPaymentConfigurationRouter } from '~/server/routers/user-payment-configuration.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// A support session acting as creator 42. Moving the creator's money out of their account (payout
// setup, withdrawals, tips, donations, bounty awards and contributions) is never support work, so each is refused.
const ctx = (impersonatedBy: number | null) =>
  ({
    acceptableOrigin: true,
    user: {
      id: 42,
      isModerator: false,
      onboarding: 0xffff,
      muted: false,
      emailVerified: new Date(),
    },
    impersonatedBy,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: {
      buzz: true,
      bounties: true,
      creatorsProgram: true,
      auctions: true,
    },
    track: undefined,
  } as never);

type Call = (c: never) => Promise<unknown>;
const withFeatures = (c: never, features: Record<string, boolean>) => {
  const base = c as { features: Record<string, boolean> };
  return { ...base, features: { ...base.features, ...features } } as never;
};
// `takesInput`: a direct call stops at input validation, after the refusal would have run.
const sites: [string, Call, boolean][] = [
  [
    'userPaymentConfiguration.getOnboardinLink',
    (c) => userPaymentConfigurationRouter.createCaller(c).getOnboardinLink(),
    false,
  ],
  [
    'userPaymentConfiguration.getTipaltiDashboardUrl',
    (c) =>
      userPaymentConfigurationRouter.createCaller(c).getTipaltiDashboardUrl({ type: 1 } as never),
    true,
  ],
  [
    'creatorProgram.joinCreatorsProgram',
    (c) => creatorProgramRouter.createCaller(c).joinCreatorsProgram(),
    false,
  ],
  [
    'creatorProgram.bankBuzz',
    (c) => creatorProgramRouter.createCaller(c).bankBuzz({} as never),
    true,
  ],
  ['creatorProgram.extractBuzz', (c) => creatorProgramRouter.createCaller(c).extractBuzz(), false],
  [
    'creatorProgram.withdrawCash',
    (c) => creatorProgramRouter.createCaller(c).withdrawCash({} as never),
    true,
  ],
  [
    'buzzWithdrawalRequest.create',
    (c) => buzzWithdrawalRequestRouter.createCaller(c).create({ amount: 'x' } as never),
    true,
  ],
  [
    'buzzWithdrawalRequest.cancel',
    (c) => buzzWithdrawalRequestRouter.createCaller(c).cancel({} as never),
    true,
  ],
  ['buzz.tipUser', (c) => buzzRouter.createCaller(c).tipUser({} as never), true],
  ['donationGoal.donate', (c) => donationGoalRouter.createCaller(c).donate({} as never), true],
  ['bountyEntry.award', (c) => bountyEntryRouter.createCaller(c).award({} as never), true],
  [
    'bounty.addBenefactorUnitAmount',
    (c) => bountyRouter.createCaller(c).addBenefactorUnitAmount({} as never),
    true,
  ],
  // One per router that gained refuseImpersonatedMoney; the ratchet lists the rest.
  ['auction.createBid', (c) => auctionRouter.createCaller(c).createBid({} as never), true],
  [
    'cosmeticShop.purchaseShopItem',
    (c) => cosmeticShopRouter.createCaller(c).purchaseShopItem({} as never),
    true,
  ],
  [
    'cosmetic.purchaseStickerUses',
    (c) => cosmeticRouter.createCaller(c).purchaseStickerUses({} as never),
    true,
  ],
  [
    'modelVersion.earlyAccessPurchase',
    (c) => modelVersionRouter.createCaller(c).earlyAccessPurchase({} as never),
    true,
  ],
  [
    'redeemableCode.consume',
    (c) => redeemableCodeRouter.createCaller(c).consume({} as never),
    true,
  ],
  [
    'subscriptions.claimPrepaidToken',
    (c) => subscriptionsRouter.createCaller(c).claimPrepaidToken({} as never),
    true,
  ],
  [
    'stripe.createSubscriptionSession',
    (c) => stripeRouter.createCaller(c).createSubscriptionSession({} as never),
    true,
  ],
  [
    'paddle.createBuzzPurchaseTransaction',
    (c) => paddleRouter.createCaller(c).createBuzzPurchaseTransaction({} as never),
    true,
  ],
  [
    'coinbase.createBuzzOrder',
    (c) => coinbaseRouter.createCaller(c).createBuzzOrder({} as never),
    true,
  ],
  [
    'resourceLoad.submit',
    // Its flag guard is read from the request's own features only when this is set.
    (c) =>
      resourceLoadRouter
        .createCaller(withFeatures(c, { resourceLoad: true, trpcFlagGuardPerRequest: true }))
        .submit({} as never),
    true,
  ],
];

describe('creator money writes refuse an impersonated session', () => {
  it.each(sites)('%s refuses before it runs', async (_name, call) => {
    await expect(call(ctx(5))).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
    });
  });

  it.each(sites.filter(([, , takesInput]) => takesInput))(
    'control: %s signed in directly passes the refusal and stops at its input',
    async (_name, call) => {
      await expect(call(ctx(null))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  );

  // Sites with no input: the control stops at the service's own first refusal instead.
  it('control: getOnboardinLink signed in directly reaches the onboarding service', async () => {
    // Which of the service's first two checks stops it depends on the test env's base URL.
    await expect(
      userPaymentConfigurationRouter.createCaller(ctx(null)).getOnboardinLink()
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(
        /^(NEXT_PUBLIC_BASE_URL not set|User stripe connect account not found)$/
      ),
    });
  });

  it('control: joinCreatorsProgram signed in directly reaches the eligibility check', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([{ score: 0, membership: null, onboarding: 0 }]);
    await expect(
      creatorProgramRouter.createCaller(ctx(null)).joinCreatorsProgram()
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'User does not meet the minimum creator score',
    });
  });
});
