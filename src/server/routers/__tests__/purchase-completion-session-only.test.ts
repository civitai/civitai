import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CacheHelpers from '~/server/utils/cache-helpers';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * Completing a purchase or redeeming a paid code or gift credits the caller's account, so it is
 * done from a signed-in browser session only: every such procedure carries `blockApiKeys`, and an
 * API key or OAuth token is refused before the handler runs, whatever its scope.
 *
 * Driven through the REAL routers and middleware chain; only the handlers (and the rate limiter,
 * and the redemption counter's Redis) are replaced.
 */

const { h, reach } = vi.hoisted(() => {
  const h = { reached: [] as string[] };
  const reach = (name: string) => async () => {
    h.reached.push(name);
    return { ok: name };
  };
  return { h, reach };
});

vi.mock('~/server/middleware.trpc', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { middleware } = await import('~/server/trpc');
  return { ...actual, rateLimit: () => middleware(async ({ next }) => next()) };
});
vi.mock('~/server/utils/cache-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof CacheHelpers>()),
  cachedCounter: () => ({ incrementBy: async () => 1, clear: async () => undefined }),
}));
vi.mock('~/server/controllers/paddle.controller', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  processCompleteBuzzTransactionHandler: reach('paddle.processCompleteBuzzTransaction'),
  purchaseBuzzWithSubscriptionHandler: reach('paddle.purchaseBuzzWithSubscription'),
}));
vi.mock('~/server/controllers/buzz.controller', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  completeStripeBuzzPurchaseHandler: reach('buzz.completeStripeBuzzPurchase'),
}));
vi.mock('~/server/controllers/paypal.controller', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  processBuzzOrderHandler: reach('paypal.processBuzzOrder'),
}));
vi.mock('~/server/controllers/nowpayments.controller', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reconcileUserDepositsHandler: reach('nowPayments.reconcileMyDeposits'),
}));
vi.mock('~/server/services/redeemableCode.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  consumeRedeemableCode: reach('redeemableCode.consume'),
}));
vi.mock('~/server/services/membership-gift.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  acceptMembershipGift: reach('membershipGift.accept'),
}));
vi.mock('~/server/services/merch.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  claimMerchOrderByKey: reach('merch.claimByKey'),
}));

const { paddleRouter } = await import('~/server/routers/paddle.router');
const { buzzRouter } = await import('~/server/routers/buzz.router');
const { paypalRouter } = await import('~/server/routers/paypal.router');
const { nowPaymentsRouter } = await import('~/server/routers/nowpayments.router');
const { redeemableCodeRouter } = await import('~/server/routers/redeemableCode.router');
const { membershipGiftRouter } = await import('~/server/routers/membership-gift.router');
const { merchRouter } = await import('~/server/routers/merch.router');

const USER = 5303;
type Credential = 'session' | 'fullPersonalKey' | 'oauthToken';

function ctx(credential: Credential) {
  const bearer =
    credential === 'fullPersonalKey'
      ? { apiKeyId: 71, apiKeyType: 'User', subject: { type: 'apiKey', id: 71 } }
      : credential === 'oauthToken'
      ? { apiKeyId: 72, apiKeyType: 'Access', subject: { type: 'oauth', id: 'some-app' } }
      : { apiKeyId: undefined };
  return {
    acceptableOrigin: true,
    user: { id: USER, isModerator: false, tier: 'free', username: `u${USER}`, onboarding: 0x1f },
    tokenScope: TokenScope.Full,
    ...bearer,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { buzz: true, giftMemberships: true } as never,
    track: { redeemableCode: async () => undefined },
  } as never;
}

/** Each gated procedure, called with a valid input. */
const PROCEDURES: Record<string, (c: Credential) => Promise<unknown>> = {
  'paddle.processCompleteBuzzTransaction': (c) =>
    paddleRouter.createCaller(ctx(c)).processCompleteBuzzTransaction({ id: 'txn_1' }),
  'paddle.purchaseBuzzWithSubscription': (c) =>
    paddleRouter
      .createCaller(ctx(c))
      .purchaseBuzzWithSubscription({ unitAmount: 1000, currency: 'USD' }),
  'buzz.completeStripeBuzzPurchase': (c) =>
    buzzRouter
      .createCaller(ctx(c))
      .completeStripeBuzzPurchase({ amount: 10000, stripePaymentIntentId: 'pi_1' }),
  'paypal.processBuzzOrder': (c) =>
    paypalRouter.createCaller(ctx(c)).processBuzzOrder({ orderId: 'ord_1' }),
  'nowPayments.reconcileMyDeposits': (c) =>
    nowPaymentsRouter.createCaller(ctx(c)).reconcileMyDeposits(),
  'redeemableCode.consume': (c) =>
    redeemableCodeRouter.createCaller(ctx(c)).consume({ code: 'AB-CD12-EF34' }),
  'membershipGift.accept': (c) =>
    membershipGiftRouter.createCaller(ctx(c)).accept({ giftId: 'gift_1' }),
  'merch.claimByKey': (c) => merchRouter.createCaller(ctx(c)).claimByKey({ key: 'merch-key-1' }),
};

beforeEach(() => {
  h.reached = [];
});

describe('purchase completion and redemption are session-only', () => {
  it.each(Object.keys(PROCEDURES))('%s: a session caller reaches the handler', async (name) => {
    await expect(PROCEDURES[name]('session')).resolves.toEqual({ ok: name });
    expect(h.reached).toEqual([name]);
  });

  it.each(Object.keys(PROCEDURES))(
    '%s: a full-scope personal API key is refused before the handler',
    async (name) => {
      await expect(PROCEDURES[name]('fullPersonalKey')).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This action cannot be performed via API key or OAuth token.',
      });
      expect(h.reached).toEqual([]);
    }
  );

  it.each(Object.keys(PROCEDURES))(
    '%s: a full-scope OAuth token is refused before the handler',
    async (name) => {
      await expect(PROCEDURES[name]('oauthToken')).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This action cannot be performed via API key or OAuth token.',
      });
      expect(h.reached).toEqual([]);
    }
  );

  // Ledger: which procedures on these routers are session-only. Fails when one is added or dropped.
  it('the session-only procedures on the payment routers are exactly these', () => {
    const sessionOnly = (prefix: string, router: unknown) =>
      Object.entries(
        (router as { _def: { procedures: Record<string, { _def: { meta?: any } }> } })._def
          .procedures
      )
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
      ].sort()
    ).toEqual(
      [
        'buzz.completeStripeBuzzPurchase',
        // Tipping spends Buzz; it was session-only before purchase completion was.
        'buzz.tipUser',
        'membershipGift.accept',
        'merch.claimByKey',
        'nowPayments.reconcileMyDeposits',
        'paddle.processCompleteBuzzTransaction',
        'paddle.purchaseBuzzWithSubscription',
        'paypal.processBuzzOrder',
        'redeemableCode.consume',
      ].sort()
    );
  });
});
