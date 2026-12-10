import { describe, expect, it, vi } from 'vitest';
import { buzzRouter } from '~/server/routers/buzz.router';
import { membershipGiftRouter } from '~/server/routers/membership-gift.router';
import { merchRouter } from '~/server/routers/merch.router';
import { nowPaymentsRouter } from '~/server/routers/nowpayments.router';
import { paddleRouter } from '~/server/routers/paddle.router';
import { paypalRouter } from '~/server/routers/paypal.router';
import { redeemableCodeRouter } from '~/server/routers/redeemableCode.router';
import { referralRouter } from '~/server/routers/referral.router';
import { subscriptionsRouter } from '~/server/routers/subscriptions.router';
import { runEnforceTokenScope } from '~/server/services/oauth/enforce-token-scope';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * Completing a purchase, redeeming a paid code or gift, or claiming or redeeming prepaid membership
 * or referral tokens credits the caller's account, and buying a membership with Buzz spends from
 * it, so each is done from a signed-in browser session only: each such procedure carries `blockApiKeys`, and an API key or OAuth token is refused before
 * the handler runs, whatever its scope. Decided in #12251.
 *
 * The refusals go through the REAL routers and middleware chain with nothing mocked: a refused
 * call never reaches its handler. The session case runs the same token-scope middleware against
 * each procedure's real meta, since past the gate the handlers call payment providers.
 */

const USER = 5303;
type Bearer = 'fullPersonalKey' | 'oauthToken';

const BEARERS: Record<Bearer, Record<string, unknown>> = {
  fullPersonalKey: { apiKeyId: 71, apiKeyType: 'User', subject: { type: 'apiKey', id: 71 } },
  oauthToken: { apiKeyId: 72, apiKeyType: 'Access', subject: { type: 'oauth', id: 'some-app' } },
};

function ctx(bearer: Bearer) {
  return {
    acceptableOrigin: true,
    user: { id: USER, isModerator: false, tier: 'free', username: `u${USER}`, onboarding: 0x1f },
    tokenScope: TokenScope.Full,
    ...BEARERS[bearer],
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { buzz: true, giftMemberships: true } as never,
    track: { redeemableCode: async () => undefined },
  } as never;
}

type AnyRouter = { _def: { procedures: Record<string, { _def: { meta?: any } }> } };

/** Each gated procedure: its router, and a call with a valid input. */
const PROCEDURES: Record<string, [AnyRouter, (b: Bearer) => Promise<unknown>]> = {
  'paddle.processCompleteBuzzTransaction': [
    paddleRouter as never,
    (b) => paddleRouter.createCaller(ctx(b)).processCompleteBuzzTransaction({ id: 'txn_1' }),
  ],
  'paddle.purchaseBuzzWithSubscription': [
    paddleRouter as never,
    (b) =>
      paddleRouter
        .createCaller(ctx(b))
        .purchaseBuzzWithSubscription({ unitAmount: 1000, currency: 'USD' }),
  ],
  'buzz.completeStripeBuzzPurchase': [
    buzzRouter as never,
    (b) =>
      buzzRouter
        .createCaller(ctx(b))
        .completeStripeBuzzPurchase({ amount: 10000, stripePaymentIntentId: 'pi_1' }),
  ],
  'paypal.processBuzzOrder': [
    paypalRouter as never,
    (b) => paypalRouter.createCaller(ctx(b)).processBuzzOrder({ orderId: 'ord_1' }),
  ],
  'nowPayments.reconcileMyDeposits': [
    nowPaymentsRouter as never,
    (b) => nowPaymentsRouter.createCaller(ctx(b)).reconcileMyDeposits(),
  ],
  'redeemableCode.consume': [
    redeemableCodeRouter as never,
    (b) => redeemableCodeRouter.createCaller(ctx(b)).consume({ code: 'AB-CD12-EF34' }),
  ],
  'membershipGift.accept': [
    membershipGiftRouter as never,
    (b) => membershipGiftRouter.createCaller(ctx(b)).accept({ giftId: 'gift_1' }),
  ],
  'merch.claimByKey': [
    merchRouter as never,
    (b) => merchRouter.createCaller(ctx(b)).claimByKey({ key: 'merch-key-1' }),
  ],
  'subscriptions.claimPrepaidToken': [
    subscriptionsRouter as never,
    (b) => subscriptionsRouter.createCaller(ctx(b)).claimPrepaidToken({ tokenId: 'token-1' }),
  ],
  'subscriptions.claimAllPrepaidTokens': [
    subscriptionsRouter as never,
    (b) => subscriptionsRouter.createCaller(ctx(b)).claimAllPrepaidTokens(),
  ],
  'subscriptions.purchaseWithBuzz': [
    subscriptionsRouter as never,
    (b) => subscriptionsRouter.createCaller(ctx(b)).purchaseWithBuzz({ priceId: 'pri_1' }),
  ],
  'referral.redeem': [
    referralRouter as never,
    (b) => referralRouter.createCaller(ctx(b)).redeem({ offerIndex: 0 }),
  ],
};
const NAMES = Object.keys(PROCEDURES);

const metaOf = (name: string) =>
  PROCEDURES[name][0]._def.procedures[name.slice(name.indexOf('.') + 1)]._def.meta;

const REFUSED = {
  code: 'FORBIDDEN',
  message: 'This action cannot be performed via API key or OAuth token.',
};

describe('purchase completion and redemption are session-only', () => {
  it.each(NAMES)('%s: a full-scope personal API key is refused', async (name) => {
    await expect(PROCEDURES[name][1]('fullPersonalKey')).rejects.toMatchObject(REFUSED);
  });

  it.each(NAMES)('%s: a full-scope OAuth token is refused', async (name) => {
    await expect(PROCEDURES[name][1]('oauthToken')).rejects.toMatchObject(REFUSED);
  });

  it.each(NAMES)('%s: a signed-in session passes the token gate', async (name) => {
    const next = vi.fn(async () => ({ ok: true }));
    await runEnforceTokenScope({
      ctx: { tokenScope: TokenScope.Full, apiKeyId: undefined, user: { id: USER } },
      meta: metaOf(name),
      path: name,
      next,
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  // Ledger: which procedures on these routers are session-only. Fails when one is added or dropped.
  it('the session-only procedures on the payment routers are exactly these', () => {
    const sessionOnly = (prefix: string, router: unknown) =>
      Object.entries((router as AnyRouter)._def.procedures)
        .filter(([, p]) => p._def.meta?.blockApiKeys === true)
        .map(([name]) => `${prefix}.${name}`);

    expect(
      [
        ...sessionOnly('paddle', paddleRouter),
        ...sessionOnly('paypal', paypalRouter),
        ...sessionOnly('nowPayments', nowPaymentsRouter),
        ...sessionOnly('redeemableCode', redeemableCodeRouter),
        ...sessionOnly('membershipGift', membershipGiftRouter),
        ...sessionOnly('merch', merchRouter),
        ...sessionOnly('buzz', buzzRouter),
        ...sessionOnly('subscriptions', subscriptionsRouter),
        ...sessionOnly('referral', referralRouter),
      ].sort()
    ).toEqual(
      [
        'buzz.completeStripeBuzzPurchase',
        // Tipping spends Buzz.
        'buzz.tipUser',
        'membershipGift.accept',
        'merch.claimByKey',
        'nowPayments.reconcileMyDeposits',
        'paddle.processCompleteBuzzTransaction',
        'paddle.purchaseBuzzWithSubscription',
        'paypal.processBuzzOrder',
        'redeemableCode.consume',
        'referral.redeem',
        'subscriptions.claimAllPrepaidTokens',
        'subscriptions.claimPrepaidToken',
        // Spends Buzz on a membership.
        'subscriptions.purchaseWithBuzz',
      ].sort()
    );
  });

  // purchaseWithBuzz is built on a procedure that already sets meta; the flag must merge into it,
  // not replace it.
  it('subscriptions.purchaseWithBuzz keeps its required scope alongside blockApiKeys', () => {
    expect(metaOf('subscriptions.purchaseWithBuzz')).toEqual({
      requiredScope: TokenScope.UserWrite,
      blockApiKeys: true,
    });
  });
});
