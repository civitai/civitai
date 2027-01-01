import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { TRPCError } from '@trpc/server';
import type * as GetServerStripeModule from '~/server/utils/get-server-stripe';
import type * as SessionInvalidationModule from '~/server/auth/session-invalidation';
import type * as ReferralServiceModule from '~/server/services/referral.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';

/**
 * Stripe pins a customer to ONE billing currency the first time they are invoiced
 * (`customer.currency`), and it is immutable. Every later subscription price for that
 * customer must be payable in it, or the call is rejected with
 *
 *   The price specified only supports `usd`. This doesn't match the expected currency: `aud`.
 *
 * That is a raw `StripeInvalidRequestError` thrown out of `checkout.sessions.create` /
 * `subscriptions.update`, so it reached the client as a tRPC INTERNAL_SERVER_ERROR (500).
 *
 * The membership IS purchasable in that currency: every membership Product carries an active
 * monthly sibling Price per supported currency, and the pricing page ships the whole set to
 * the browser. What the browser cannot know is which currency the customer is pinned to —
 * `customer.currency` is a Stripe-side fact with no representation in our database. So the
 * fix is a server-side substitution: resolve the sibling Price in the pinned currency and
 * charge that. These tests pin the substitution on BOTH paths (new Checkout session and
 * in-place plan change), the scoping of the lookup, the case normalisation, and the two
 * cases where no single correct answer exists and a typed error is the honest answer.
 */

const { mockGetServerStripe, mockRefreshSession, mockBindReferralCodeForUser } = vi.hoisted(() => ({
  mockGetServerStripe: vi.fn(),
  mockRefreshSession: vi.fn(),
  mockBindReferralCodeForUser: vi.fn(),
}));

// Surgical: spread the original and override the one symbol, so a module that later gains
// an export does not turn this file into a collection failure reported as "no tests".
vi.mock('~/server/utils/get-server-stripe', async (importOriginal) => ({
  ...(await importOriginal<typeof GetServerStripeModule>()),
  getServerStripe: (...args: unknown[]) => mockGetServerStripe(...args),
}));
vi.mock('~/server/auth/session-invalidation', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionInvalidationModule>()),
  refreshSession: (...args: unknown[]) => mockRefreshSession(...args),
}));
vi.mock('~/server/services/referral.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ReferralServiceModule>()),
  bindReferralCodeForUser: (...args: unknown[]) => mockBindReferralCodeForUser(...args),
}));
// The block-attribution validator has its own suite and pulls in the block registry. No
// test here passes a `blockAttribution`, so the stub is only keeping that import graph out.
vi.mock('~/server/services/blocks/attribution-validator.service', () => ({
  validateBuzzPurchaseAttribution: ({ metadata }: { metadata: Record<string, unknown> }) =>
    Promise.resolve(metadata),
}));
// Imported by stripe.service (getOrCreateVault) and unreachable from this function; mocked
// to cut the transitive common.service → caches → selectors → Prisma.validator chain.
vi.mock('~/server/services/vault.service', () => ({
  getOrCreateVault: vi.fn(),
}));

import {
  PLAN_CHANGE_MESSAGES,
  createSubscribeSession,
  previewSubscriptionChange,
} from '../stripe.service';

const USER = { id: 100, email: 'buyer@example.com' };
// Deliberately not spelled with Stripe's real id prefixes where it would matter: nothing
// here parses a prefix, and secret scans treat those shapes as live identifiers.
const CUSTOMER_ID = 'customer_fixture';
const GOLD_PRODUCT_ID = 'product_fixture_gold';
const BRONZE_PRODUCT_ID = 'product_fixture_bronze';
const GOLD_PRICE_USD = 'fixture_gold_usd';
const GOLD_PRICE_AUD = 'fixture_gold_aud';
const GOLD_PRICE_AUD_QUARTERLY = 'fixture_gold_aud_quarterly';
const BRONZE_PRICE_USD = 'fixture_bronze_usd';

let mockCheckoutSessionsCreate: ReturnType<typeof vi.fn>;
let mockSubscriptionsUpdate: ReturnType<typeof vi.fn>;
let mockSubscriptionsList: Mock<(...args: unknown[]) => Promise<any>>;
let mockCustomersRetrieve: ReturnType<typeof vi.fn>;
let mockPricesRetrieve: ReturnType<typeof vi.fn>;
let mockPricesList: ReturnType<typeof vi.fn>;
let mockInvoicesRetrieveUpcoming: ReturnType<typeof vi.fn>;

// An in-place plan change goes ahead only with the amount the member confirmed, which must equal
// Stripe's preview. Every plan change here confirms the previewed amount.
const PREVIEW_AMOUNT_DUE = 2500;

/**
 * @param customerCurrency what Stripe has pinned the customer to — `null` for a customer
 *   that has never been invoiced, which is the unconstrained case.
 * @param priceCurrency the currency of the Price the caller asked for.
 * @param currencyOptions extra currencies the requested Price itself can be paid in.
 * @param siblings what `prices.list` returns for the pinned currency.
 * @param withActiveBronzeSubscription when set, the customer already holds a plan, so the
 *   call takes the in-place `subscriptions.update` path instead of Checkout.
 */
function stubStripe({
  customerCurrency,
  priceCurrency = 'usd',
  currencyOptions,
  siblings = [],
  withActiveBronzeSubscription = false,
}: {
  customerCurrency: string | null;
  priceCurrency?: string;
  currencyOptions?: Record<string, unknown>;
  siblings?: Array<Record<string, unknown>>;
  withActiveBronzeSubscription?: boolean;
}) {
  mockSubscriptionsList.mockResolvedValue({
    data: withActiveBronzeSubscription
      ? [
          {
            id: 'subscription_fixture',
            status: 'active',
            items: {
              data: [
                {
                  id: 'subscription_item_fixture',
                  subscription: 'subscription_fixture',
                  price: {
                    id: BRONZE_PRICE_USD,
                    product: BRONZE_PRODUCT_ID,
                    recurring: { interval: 'month', interval_count: 1 },
                  },
                },
              ],
            },
          },
        ]
      : [],
  });
  mockCustomersRetrieve.mockResolvedValue({
    id: CUSTOMER_ID,
    // No `deleted` key: a real Stripe.Customer does not carry one — only DeletedCustomer
    // does, as `true`. The service reads it for falsiness, so absent is the truthful shape.
    currency: customerCurrency,
    // Set so the plan-change path never reaches the payment-method lookup.
    default_source: 'card_fixture',
  });
  mockPricesRetrieve.mockResolvedValue({
    id: GOLD_PRICE_USD,
    product: GOLD_PRODUCT_ID,
    currency: priceCurrency,
    // Monthly, billed every month — the shape every membership price has. Both fields are
    // load-bearing: the lookup filters on `interval` at the API and on `interval_count`
    // afterwards, because Stripe's list endpoint has no filter for the latter.
    recurring: { interval: 'month', interval_count: 1 },
    ...(currencyOptions ? { currency_options: currencyOptions } : {}),
  });
  mockPricesList.mockResolvedValue({ data: siblings });
}

/** The AUD sibling of the Gold monthly price, at a genuinely different amount. */
const AUD_SIBLING = {
  id: GOLD_PRICE_AUD,
  product: GOLD_PRODUCT_ID,
  currency: 'aud',
  unit_amount: 8000,
  recurring: { interval: 'month', interval_count: 1 },
};

async function subscribe() {
  return createSubscribeSession({
    priceId: GOLD_PRICE_USD,
    customerId: CUSTOMER_ID,
    user: USER,
    confirmedAmountDue: PREVIEW_AMOUNT_DUE,
    confirmedCurrency: 'usd',
  });
}

beforeEach(() => {
  vi.clearAllMocks();

  mockCheckoutSessionsCreate = vi.fn().mockResolvedValue({
    id: 'checkout_session_fixture',
    url: 'https://checkout.example.test/session',
  });
  mockSubscriptionsUpdate = vi.fn().mockResolvedValue({});
  mockSubscriptionsList = vi.fn();
  mockCustomersRetrieve = vi.fn();
  mockPricesRetrieve = vi.fn();
  mockPricesList = vi.fn();
  mockInvoicesRetrieveUpcoming = vi.fn().mockResolvedValue({
    currency: 'usd',
    amount_due: PREVIEW_AMOUNT_DUE,
    total: PREVIEW_AMOUNT_DUE,
    subtotal: PREVIEW_AMOUNT_DUE,
    lines: { data: [] },
    total_discount_amounts: [],
    period_end: 1,
    next_payment_attempt: 1,
  });

  mockGetServerStripe.mockResolvedValue({
    checkout: { sessions: { create: mockCheckoutSessionsCreate } },
    subscriptions: {
      list: mockSubscriptionsList,
      update: mockSubscriptionsUpdate,
      // Read back after a failed update: the subscription as listed, so the change did not apply.
      retrieve: vi.fn(async () => (await mockSubscriptionsList())?.data?.[0]),
      resume: vi.fn(),
    },
    customers: { retrieve: mockCustomersRetrieve, update: vi.fn() },
    prices: { retrieve: mockPricesRetrieve, list: mockPricesList },
    invoices: { retrieveUpcoming: mockInvoicesRetrieveUpcoming, retrieve: vi.fn() },
    paymentMethods: { list: vi.fn().mockResolvedValue({ data: [] }) },
    coupons: { create: vi.fn(), del: vi.fn().mockResolvedValue({}) },
  });
  mockRefreshSession.mockResolvedValue(undefined);
  mockBindReferralCodeForUser.mockResolvedValue(undefined);

  // env.TIER_METADATA_KEY defaults to 'tier'; the filter keys off its presence.
  dbMock.dbRead.product.findMany.mockResolvedValue([
    { id: GOLD_PRODUCT_ID, metadata: { tier: 'gold' } },
    { id: BRONZE_PRODUCT_ID, metadata: { tier: 'bronze' } },
  ]);
});

describe('createSubscribeSession — charges the sibling price in the pinned currency', () => {
  it('sends Checkout the AUD price, not the USD one the caller asked for', async () => {
    // The whole point of the change. Before it, this call handed Stripe the USD price for a
    // customer Stripe will only bill in AUD, and the rejection came back as a 500.
    stubStripe({ customerCurrency: 'aud', siblings: [AUD_SIBLING] });

    await expect(subscribe()).resolves.toMatchObject({ sessionId: 'checkout_session_fixture' });

    expect(mockCheckoutSessionsCreate).toHaveBeenCalledTimes(1);
    expect(mockCheckoutSessionsCreate.mock.calls[0][0].line_items).toEqual([
      { price: GOLD_PRICE_AUD, quantity: 1 },
    ]);
  });

  it('substitutes on the plan-change path too, which charges with no confirmation screen', async () => {
    // `subscriptions.update` rejects on a currency mismatch exactly as Checkout does, so a
    // substitution in front of only one of them would still 500 every pinned member's
    // upgrade — and this is the path that takes the money immediately.
    stubStripe({
      customerCurrency: 'aud',
      siblings: [AUD_SIBLING],
      withActiveBronzeSubscription: true,
    });

    await subscribe();

    expect(mockSubscriptionsUpdate).toHaveBeenCalledTimes(1);
    expect(mockSubscriptionsUpdate.mock.calls[0][1].items).toEqual([
      { id: 'subscription_item_fixture', price: GOLD_PRICE_AUD },
    ]);
  });

  it('scopes the lookup to the same product, active, recurring and the same interval', async () => {
    // Each of these narrows a way the substitute could be the wrong thing to charge: another
    // tier, a retired price, a one-off, or a yearly plan standing in for a monthly one. The
    // product filter also keeps the lookup inside Stripe's own catalog — our Price table
    // holds rows for another payment provider under the same tier names.
    stubStripe({ customerCurrency: 'aud', siblings: [AUD_SIBLING] });

    await subscribe();

    expect(mockPricesList).toHaveBeenCalledTimes(1);
    expect(mockPricesList.mock.calls[0][0]).toMatchObject({
      product: GOLD_PRODUCT_ID,
      currency: 'aud',
      active: true,
      type: 'recurring',
      recurring: { interval: 'month' },
    });
  });

  it('will not substitute a price billed every 3 months for a monthly one', async () => {
    // `interval_count` is NOT a filter on Stripe's list endpoint, so it has to be applied
    // after the call. Without that, this quarterly price is the single candidate and gets
    // charged — 3x the billing period at an amount nobody picked.
    stubStripe({
      customerCurrency: 'aud',
      siblings: [
        {
          id: GOLD_PRICE_AUD_QUARTERLY,
          product: GOLD_PRODUCT_ID,
          currency: 'aud',
          unit_amount: 22000,
          recurring: { interval: 'month', interval_count: 3 },
        },
      ],
    });

    await expect(subscribe()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });

  it('normalises case on the customer side, so an upper-case pin still resolves', async () => {
    // Stripe documents `customer.currency` as lower-case, so this is defence rather than a
    // contract — but the value is compared against catalog data whose other payment provider
    // spells the same currencies in upper case, and the list call must be asked in the
    // currency Stripe expects regardless of what arrived.
    stubStripe({ customerCurrency: 'AUD', siblings: [AUD_SIBLING] });

    await subscribe();

    expect(mockPricesList.mock.calls[0][0]).toMatchObject({ currency: 'aud' });
    expect(mockCheckoutSessionsCreate.mock.calls[0][0].line_items).toEqual([
      { price: GOLD_PRICE_AUD, quantity: 1 },
    ]);
  });
});

describe('createSubscribeSession — leaves the requested price alone when it is payable', () => {
  it('proceeds for a customer Stripe has not pinned to a currency yet', async () => {
    stubStripe({ customerCurrency: null });

    await expect(subscribe()).resolves.toMatchObject({ sessionId: 'checkout_session_fixture' });
    expect(mockPricesList).not.toHaveBeenCalled();
    expect(mockCheckoutSessionsCreate.mock.calls[0][0].line_items).toEqual([
      { price: GOLD_PRICE_USD, quantity: 1 },
    ]);
  });

  it('proceeds when the currencies match, comparing case-insensitively on BOTH sides', async () => {
    // Vary BOTH operands in the one case: with only the customer side varied, dropping
    // `.toLowerCase()` from the price side survives the whole file, and the comment would be
    // claiming coverage the body does not provide.
    stubStripe({ customerCurrency: 'USD', priceCurrency: 'UsD' });

    await expect(subscribe()).resolves.toMatchObject({ sessionId: 'checkout_session_fixture' });
    expect(mockPricesList).not.toHaveBeenCalled();
    expect(mockCheckoutSessionsCreate.mock.calls[0][0].line_items).toEqual([
      { price: GOLD_PRICE_USD, quantity: 1 },
    ]);
  });

  it('proceeds when the requested price itself declares the customer currency', async () => {
    // A multi-currency Price is payable in every currency it declares, so there is nothing
    // to substitute. Our catalog does not use this today — but Stripe supports it, and
    // without the check, provisioning `currency_options` on a Price would turn a purchase
    // that works into a rejection.
    stubStripe({ customerCurrency: 'aud', currencyOptions: { aud: { unit_amount: 8000 } } });

    await expect(subscribe()).resolves.toMatchObject({ sessionId: 'checkout_session_fixture' });
    expect(mockPricesList).not.toHaveBeenCalled();
    expect(mockCheckoutSessionsCreate.mock.calls[0][0].line_items).toEqual([
      { price: GOLD_PRICE_USD, quantity: 1 },
    ]);
  });

  it('still substitutes when the price declares OTHER currencies but not the customer’s', async () => {
    // The half-provisioned Price: somebody adds EUR and GBP to the membership Price and not
    // AUD. A check that merely noticed `currency_options` EXISTS would wave this straight
    // into the Stripe 500, while every other test in this file stayed green — the
    // substitution cases never set the field, and the payable case only sets a MATCHING key.
    // Pins the key lookup, not the field's presence.
    stubStripe({
      customerCurrency: 'aud',
      currencyOptions: { eur: { unit_amount: 5000 }, gbp: { unit_amount: 4000 } },
      siblings: [AUD_SIBLING],
    });

    await subscribe();

    expect(mockCheckoutSessionsCreate.mock.calls[0][0].line_items).toEqual([
      { price: GOLD_PRICE_AUD, quantity: 1 },
    ]);
  });

  it('asks Stripe to expand currency_options, or the branch above can never fire live', async () => {
    // 🔴 The `currency_options` tests are only meaningful if the real API returns the field.
    // It is an EXPANDABLE field on Price — like `tiers`, omitted unless requested, which is
    // why the SDK types it optional while `currency` is not. A mock hands it over regardless,
    // so without this assertion that branch would be dead in production and every test above
    // it would still be green: the fixture would encode a shape the real call never produces.
    stubStripe({ customerCurrency: null });
    await subscribe();

    expect(mockPricesRetrieve).toHaveBeenCalledWith(
      GOLD_PRICE_USD,
      expect.objectContaining({ expand: expect.arrayContaining(['currency_options']) }),
      expect.anything()
    );
  });
});

describe('createSubscribeSession — the two cases with no single right answer', () => {
  // The messages are asserted WHOLE rather than by keyword. These strings are the entire
  // user-facing output of this failure, and the previous version of this fix shipped a
  // message that told the customer the membership could not be purchased at all — which was
  // false. A keyword assertion cannot catch a reword back into a false claim; pinning the
  // string means a reword has to be deliberate.
  const NOT_SOLD_MESSAGE =
    'Your billing account is set up in AUD, and this membership is not currently sold in AUD. ' +
    "Stripe does not allow an account's billing currency to change once it is set. Please " +
    'contact support and we can look at the options for your account.';

  const AMBIGUOUS_MESSAGE =
    'We could not determine the price of this membership in AUD, the currency your billing ' +
    'account is set up in. Please contact support so we can correct it — you have not been ' +
    'charged.';

  it('rejects with a typed 4xx when the membership is genuinely not sold in the currency', async () => {
    stubStripe({ customerCurrency: 'aud', siblings: [] });

    const error = (await subscribe().catch((e) => e)) as TRPCError;

    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toBe(NOT_SOLD_MESSAGE);
  });

  it('does not claim the membership cannot be purchased, because that was the false premise', async () => {
    // The refuted version of this fix asserted the purchase was impossible. It is not: the
    // sibling prices exist, and the tests above charge them. This one exists so the false
    // sentence cannot come back without a test going red.
    stubStripe({ customerCurrency: 'aud', siblings: [] });

    const error = (await subscribe().catch((e) => e)) as TRPCError;

    expect(error.message).not.toMatch(/cannot be purchased/i);
  });

  it('refuses rather than guessing when more than one active price matches', async () => {
    // Real catalogs grow duplicates. Picking one charges an amount nobody chose, and the
    // amounts in a duplicated row are not necessarily close to each other.
    stubStripe({
      customerCurrency: 'aud',
      siblings: [
        AUD_SIBLING,
        { ...AUD_SIBLING, id: 'fixture_gold_aud_duplicate', unit_amount: 88000 },
      ],
    });

    const error = (await subscribe().catch((e) => e)) as TRPCError;

    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toBe(AMBIGUOUS_MESSAGE);
  });

  it('reaches neither Stripe charging call in either case', async () => {
    stubStripe({ customerCurrency: 'aud', siblings: [], withActiveBronzeSubscription: true });
    await subscribe().catch(() => undefined);

    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });
});

describe('createSubscribeSession — a gifted month armed for the plan being left', () => {
  const ARMED_GIFT = { id: 'gift_fixture', armedCouponId: 'gift_coupon_fixture' };
  const changePlan = () => {
    stubStripe({ customerCurrency: 'usd', withActiveBronzeSubscription: true });
    return subscribe();
  };

  it('is cleared in the same call that changes the plan, so it cannot land on that invoice', async () => {
    dbMock.dbWrite.membershipGift.findFirst.mockResolvedValue(ARMED_GIFT);

    await changePlan();

    const params = mockSubscriptionsUpdate.mock.calls[0][1];
    expect(params.coupon).toBe('');
    expect(params).not.toHaveProperty('discounts');
    expect(dbMock.dbWrite.membershipGift.update).toHaveBeenCalledWith({
      where: { id: 'gift_fixture' },
      data: { armedCouponId: null, armedAt: null },
    });
  });

  it('is pointed at again when the plan change fails, because the discount is still there', async () => {
    dbMock.dbWrite.membershipGift.findFirst.mockResolvedValue(ARMED_GIFT);
    mockSubscriptionsUpdate.mockRejectedValue(new Error('card_declined'));

    await expect(changePlan()).rejects.toThrow('card_declined');

    const lastUpdate = dbMock.dbWrite.membershipGift.update.mock.calls.at(-1)?.[0];
    expect(lastUpdate).toMatchObject({
      where: { id: 'gift_fixture' },
      data: { armedCouponId: 'gift_coupon_fixture' },
    });
  });

  it('drops any pending move back from a gift, because the member chose this plan', async () => {
    await changePlan();

    expect(dbMock.dbWrite.membershipGift.updateMany).toHaveBeenCalledWith({
      where: { holderId: USER.id, revertPriceId: { not: null } },
      data: { revertPriceId: null },
    });
  });

  it('keeps the pending move back when the plan change fails', async () => {
    mockSubscriptionsUpdate.mockRejectedValue(new Error('card_declined'));

    await expect(changePlan()).rejects.toThrow('card_declined');

    expect(dbMock.dbWrite.membershipGift.updateMany).not.toHaveBeenCalled();
  });

  it('leaves the call as it was for a member with no month armed', async () => {
    dbMock.dbWrite.membershipGift.findFirst.mockResolvedValue(null);

    await changePlan();

    const params = mockSubscriptionsUpdate.mock.calls[0][1];
    expect(params).not.toHaveProperty('coupon');
    expect(params.discounts).toEqual([]);
    expect(dbMock.dbWrite.membershipGift.update).not.toHaveBeenCalled();
  });
});

describe('createSubscribeSession — an upgrade that is not paid', () => {
  const HOSTED_INVOICE_URL = 'https://invoice.example.test/pay';
  const upgrade = (input: { refCode?: string } = {}) => {
    stubStripe({ customerCurrency: 'usd', withActiveBronzeSubscription: true });
    return createSubscribeSession({
      priceId: GOLD_PRICE_USD,
      customerId: CUSTOMER_ID,
      user: USER,
      confirmedAmountDue: PREVIEW_AMOUNT_DUE,
      confirmedCurrency: 'usd',
      ...input,
    });
  };
  const unpaid = (hosted_invoice_url: string | null) => ({
    id: 'subscription_fixture',
    status: 'active',
    pending_update: { expires_at: 1 },
    latest_invoice: { id: 'invoice_fixture', status: 'open', hosted_invoice_url },
  });

  it('asks Stripe to hold the plan change until the invoice is paid', async () => {
    await upgrade();

    expect(mockSubscriptionsUpdate.mock.calls[0][1]).toMatchObject({
      payment_behavior: 'pending_if_incomplete',
      expand: ['latest_invoice'],
    });
  });

  it('sends the member to pay the invoice, not to the success page', async () => {
    mockSubscriptionsUpdate.mockResolvedValue(unpaid(HOSTED_INVOICE_URL));

    await expect(upgrade()).resolves.toEqual({ sessionId: null, url: HOSTED_INVOICE_URL });
    expect(mockRefreshSession).not.toHaveBeenCalled();
  });

  it('keeps a pending move back from a gift, because a held upgrade changes no plan until paid', async () => {
    mockSubscriptionsUpdate.mockResolvedValue(unpaid(HOSTED_INVOICE_URL));

    await upgrade();

    expect(dbMock.dbWrite.membershipGift.updateMany).not.toHaveBeenCalled();
  });

  it('says the membership is unchanged when there is no invoice page to send them to', async () => {
    mockSubscriptionsUpdate.mockResolvedValue(unpaid(null));

    const error = (await upgrade().catch((e) => e)) as TRPCError;

    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toBe(
      'Your payment for the upgrade did not go through, so your current membership is unchanged. Please check your payment method and try again.'
    );
  });

  it.each([
    ['an invoice page', HOSTED_INVOICE_URL],
    ['no invoice page', null],
  ])(
    'leaves the gifted month released when the change is held, with %s',
    async (_label, hostedUrl) => {
      // Stripe test mode: `coupon: ''` takes effect at once even while the price change is
      // held, so re-pointing the row at the coupon would arm a month the subscription no
      // longer carries, and the webhook would then refuse to arm it ('already-armed').
      dbMock.dbWrite.membershipGift.findFirst.mockResolvedValue({
        id: 'gift_fixture',
        armedCouponId: 'gift_coupon_fixture',
      });
      mockSubscriptionsUpdate.mockResolvedValue(unpaid(hostedUrl));

      await upgrade().catch(() => undefined);

      expect(mockSubscriptionsUpdate.mock.calls[0][1].coupon).toBe('');
      expect(dbMock.dbWrite.membershipGift.update.mock.calls).toEqual([
        [{ where: { id: 'gift_fixture' }, data: { armedCouponId: null, armedAt: null } }],
      ]);
    }
  );

  it('still binds the referral code when the change is held', async () => {
    mockSubscriptionsUpdate.mockResolvedValue(unpaid(HOSTED_INVOICE_URL));

    await upgrade({ refCode: ' friend1 ' });

    expect(mockBindReferralCodeForUser).toHaveBeenCalledWith(USER.id, 'FRIEND1');
  });

  it('still sends the member to the invoice when binding the referral code fails', async () => {
    mockSubscriptionsUpdate.mockResolvedValue(unpaid(HOSTED_INVOICE_URL));
    mockBindReferralCodeForUser.mockRejectedValue(new Error('referral service down'));

    await expect(upgrade({ refCode: 'FRIEND1' })).resolves.toEqual({
      sessionId: null,
      url: HOSTED_INVOICE_URL,
    });
  });

  it('binds nothing when no referral code was given', async () => {
    mockSubscriptionsUpdate.mockResolvedValue(unpaid(HOSTED_INVOICE_URL));

    await upgrade();

    expect(mockBindReferralCodeForUser).not.toHaveBeenCalled();
  });

  it('still lands on the success page when the upgrade is paid', async () => {
    mockSubscriptionsUpdate.mockResolvedValue({ id: 'subscription_fixture', pending_update: null });

    await expect(upgrade()).resolves.toEqual({
      sessionId: null,
      url: `/payment/success?cid=${CUSTOMER_ID.slice(-8)}`,
    });
  });

  it('leaves a downgrade unheld, so it is not charged and applies at the next renewal', async () => {
    stubStripe({ customerCurrency: 'usd' });
    mockSubscriptionsList.mockResolvedValue({
      data: [
        {
          id: 'subscription_fixture',
          status: 'active',
          items: {
            data: [
              {
                id: 'subscription_item_fixture',
                subscription: 'subscription_fixture',
                price: {
                  id: GOLD_PRICE_USD,
                  product: GOLD_PRODUCT_ID,
                  recurring: { interval: 'month', interval_count: 1 },
                },
              },
            ],
          },
        },
      ],
    });
    mockPricesRetrieve.mockResolvedValue({
      id: BRONZE_PRICE_USD,
      product: BRONZE_PRODUCT_ID,
      currency: 'usd',
      recurring: { interval: 'month', interval_count: 1 },
    });

    await expect(
      createSubscribeSession({
        priceId: BRONZE_PRICE_USD,
        customerId: CUSTOMER_ID,
        user: USER,
        confirmedAmountDue: 0,
        confirmedCurrency: 'usd',
      })
    ).resolves.toEqual({
      sessionId: null,
      url: '/user/membership?downgraded=true&tier=bronze',
    });
    const params = mockSubscriptionsUpdate.mock.calls[0][1];
    expect(params.payment_behavior).toBeUndefined();
    expect(params.billing_cycle_anchor).toBe('unchanged');
  });
});

describe('createSubscribeSession — membership checkout takes cards only', () => {
  it('offers only card in a new-membership Checkout, so no bank debit can start one', async () => {
    // Without this the account's default payment methods apply, bank debit included: the
    // membership goes active at once and the debit bounces days later. Do not add 'link'
    // here — Link can pay from a bank account and reopens the same hole.
    stubStripe({ customerCurrency: null });

    await subscribe();

    expect(mockCheckoutSessionsCreate.mock.calls[0][0].payment_method_types).toEqual(['card']);
  });

  it('changes an existing plan in place, without a Checkout session', async () => {
    stubStripe({ customerCurrency: 'usd', withActiveBronzeSubscription: true });

    await subscribe();

    expect(mockSubscriptionsUpdate).toHaveBeenCalledTimes(1);
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });
});

/**
 * An in-place membership plan change charges the saved card at once. It goes ahead only with the
 * amount due the member confirmed, and only while that still equals Stripe's preview of the same
 * update. Its own fixtures; Stripe and Redis are faked at the boundary.
 */
describe('plan change confirmation', () => {
  const SUBSCRIPTION_ID = 'subscription_fixture';
  const ITEM_ID = 'subscription_item_fixture';
  const BRONZE = 'product_fixture_bronze';
  const GOLD = 'product_fixture_gold';
  const PRICES = {
    bronzeMonth: { id: 'bronze_month', product: BRONZE, interval: 'month' },
    bronzeYear: { id: 'bronze_year', product: BRONZE, interval: 'year' },
    goldMonth: { id: 'gold_month', product: GOLD, interval: 'month' },
  } as const;
  type Fixture = (typeof PRICES)[keyof typeof PRICES];
  const asStripePrice = (p: Fixture) => ({
    id: p.id,
    product: p.product,
    currency: 'usd',
    recurring: { interval: p.interval, interval_count: 1 },
  });

  const PREVIEW_DUE = 5000;
  const OLD_INVOICE = { id: 'invoice_old', billing_reason: 'subscription_cycle', amount_due: 1000 };

  let stripeFake: {
    subscriptions: Record<string, ReturnType<typeof vi.fn>>;
    customers: Record<string, ReturnType<typeof vi.fn>>;
    prices: Record<string, ReturnType<typeof vi.fn>>;
    invoices: Record<string, ReturnType<typeof vi.fn>>;
    paymentMethods: Record<string, ReturnType<typeof vi.fn>>;
    coupons: Record<string, ReturnType<typeof vi.fn>>;
    checkout: { sessions: Record<string, ReturnType<typeof vi.fn>> };
    billingPortal: { sessions: Record<string, ReturnType<typeof vi.fn>> };
  };

  function member({
    current = PRICES.bronzeMonth,
    status = 'active',
    pendingUpdate = false,
    cancelAtPeriodEnd = false,
  }: {
    current?: Fixture;
    status?: string;
    pendingUpdate?: boolean;
    cancelAtPeriodEnd?: boolean;
  } = {}) {
    stripeFake.subscriptions.list.mockResolvedValue({
      data: [
        {
          id: SUBSCRIPTION_ID,
          status,
          cancel_at_period_end: cancelAtPeriodEnd,
          cancel_at: cancelAtPeriodEnd ? 1_900_000_000 : null,
          current_period_end: 1_900_000_000,
          pending_update: pendingUpdate ? { expires_at: 1 } : null,
          latest_invoice: OLD_INVOICE.id,
          items: {
            data: [{ id: ITEM_ID, subscription: SUBSCRIPTION_ID, price: asStripePrice(current) }],
          },
        },
      ],
    });
  }

  function wants(target: Fixture) {
    stripeFake.prices.retrieve.mockResolvedValue(asStripePrice(target));
  }

  const change = (target: Fixture, confirmed?: { amount: number; currency: string }) =>
    createSubscribeSession({
      priceId: target.id,
      customerId: CUSTOMER_ID,
      user: USER,
      ...(confirmed
        ? { confirmedAmountDue: confirmed.amount, confirmedCurrency: confirmed.currency }
        : {}),
    });

  /** Every Stripe or DB write the in-place branch can make before or as it charges. */
  function expectNoWrites() {
    expect(stripeFake.subscriptions.update).not.toHaveBeenCalled();
    expect(stripeFake.subscriptions.resume).not.toHaveBeenCalled();
    expect(stripeFake.customers.update).not.toHaveBeenCalled();
    expect(stripeFake.coupons.del).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.membershipGift.update).not.toHaveBeenCalled();
  }

  const BYPASS_FLAG = FLIPT_FEATURE_FLAGS.MEMBERSHIP_PLAN_CHANGE_CONFIRM_BYPASS;
  /** The live Flipt client's local overrides (what FLIPT_LOCAL_OVERRIDES feeds); no mock stands in. */
  const fliptOverrides = () =>
    (
      globalThis as unknown as {
        __civitaiFliptClient: { config: { localOverrides: Record<string, string> } };
      }
    ).__civitaiFliptClient.config.localOverrides;

  const mismatchLogs = () =>
    loggingMock.logToAxiom.mock.calls.filter(
      ([entry]) => (entry as { name?: string })?.name === 'membership-plan-change-charge-mismatch'
    );

  beforeEach(() => {
    vi.clearAllMocks();
    stripeFake = {
      subscriptions: {
        list: vi.fn(),
        update: vi.fn().mockResolvedValue({
          id: SUBSCRIPTION_ID,
          pending_update: null,
          latest_invoice: {
            id: 'invoice_new',
            billing_reason: 'subscription_update',
            amount_due: PREVIEW_DUE,
          },
        }),
        retrieve: vi.fn(),
        resume: vi.fn(),
      },
      customers: {
        retrieve: vi
          .fn()
          .mockResolvedValue({ id: CUSTOMER_ID, currency: 'usd', default_source: null }),
        update: vi.fn(),
      },
      prices: { retrieve: vi.fn(), list: vi.fn() },
      invoices: {
        retrieveUpcoming: vi.fn().mockResolvedValue({
          currency: 'usd',
          amount_due: PREVIEW_DUE,
          total: PREVIEW_DUE,
          subtotal: PREVIEW_DUE,
          lines: { data: [] },
          total_discount_amounts: [],
          period_end: 2_000_000_000,
          next_payment_attempt: 2_000_000_000,
        }),
        retrieve: vi.fn().mockResolvedValue({
          id: OLD_INVOICE.id,
          hosted_invoice_url: 'https://invoice.example.test/pay',
        }),
      },
      paymentMethods: { list: vi.fn().mockResolvedValue({ data: [{ id: 'card_fixture' }] }) },
      coupons: { create: vi.fn(), del: vi.fn().mockResolvedValue({}) },
      checkout: { sessions: { create: vi.fn() } },
      billingPortal: { sessions: { create: vi.fn().mockResolvedValue({ url: '/portal' }) } },
    };
    mockGetServerStripe.mockResolvedValue(stripeFake);
    mockRefreshSession.mockResolvedValue(undefined);
    dbMock.dbRead.product.findMany.mockResolvedValue([
      { id: GOLD, metadata: { tier: 'gold' } },
      { id: BRONZE, metadata: { tier: 'bronze' } },
    ]);
    dbMock.dbWrite.membershipGift.findFirst.mockResolvedValue(null);
    redisMock.redis.set.mockResolvedValue('OK');
    member();
    wants(PRICES.goldMonth);
  });

  describe('createSubscribeSession — an in-place plan change needs the confirmed amount', () => {
    it('RED CONTROL: refuses an upgrade sent without a confirmed amount, before any write', async () => {
      const error = (await change(PRICES.goldMonth).catch((e) => e)) as TRPCError;

      expect(error.message).toBe(PLAN_CHANGE_MESSAGES.refresh);
      expectNoWrites();
    });

    it('refuses an unconfirmed change when the bypass flag cannot be read (Flipt unreachable, flag absent)', async () => {
      // No override and no Flipt in tests: the real isFlipt read answers false, as for a 404.
      expect(fliptOverrides()[BYPASS_FLAG]).toBeUndefined();

      await expect(change(PRICES.goldMonth)).rejects.toThrow(PLAN_CHANGE_MESSAGES.refresh);
      expectNoWrites();
    });

    it('CONTROL: lets an unconfirmed change through only when the bypass flag reads on', async () => {
      fliptOverrides()[BYPASS_FLAG] = 'on';
      try {
        await expect(change(PRICES.goldMonth)).resolves.toMatchObject({ sessionId: null });
        expect(stripeFake.subscriptions.update).toHaveBeenCalledTimes(1);
      } finally {
        delete fliptOverrides()[BYPASS_FLAG];
      }
    });

    it('refuses when the confirmed amount is not what Stripe now previews', async () => {
      const error = (await change(PRICES.goldMonth, { amount: 4500, currency: 'usd' }).catch(
        (e) => e
      )) as TRPCError;

      expect(error.message).toBe(PLAN_CHANGE_MESSAGES.refresh);
      expectNoWrites();
    });

    it('refuses a confirmed amount in another currency', async () => {
      await expect(
        change(PRICES.goldMonth, { amount: PREVIEW_DUE, currency: 'eur' })
      ).rejects.toThrow(PLAN_CHANGE_MESSAGES.refresh);
      expectNoWrites();
    });

    it('refuses a same-interval downgrade sent without confirmation, though it charges nothing now', async () => {
      member({ current: PRICES.goldMonth });
      wants(PRICES.bronzeMonth);

      await expect(change(PRICES.bronzeMonth)).rejects.toThrow(PLAN_CHANGE_MESSAGES.refresh);
      expectNoWrites();
    });

    it('charges with exactly the change it previewed when the amounts match', async () => {
      await expect(
        change(PRICES.goldMonth, { amount: PREVIEW_DUE, currency: 'usd' })
      ).resolves.toEqual({
        sessionId: null,
        url: `/payment/success?cid=${CUSTOMER_ID.slice(-8)}`,
      });

      const preview = stripeFake.invoices.retrieveUpcoming.mock.calls[0][0];
      const update = stripeFake.subscriptions.update.mock.calls[0][1];
      expect(update.items).toEqual(preview.subscription_items);
      expect(update.billing_cycle_anchor).toBe(preview.subscription_billing_cycle_anchor);
      expect(update.proration_behavior).toBe(preview.subscription_proration_behavior);
      expect(update.billing_cycle_anchor).toBe('now');
      expect(update.proration_behavior).toBe('none');
      // No gift armed: the update clears nothing it would not keep, and the preview inherits.
      expect(update.discounts).toEqual([]);
      expect(preview).not.toHaveProperty('coupon');
      expect(preview).not.toHaveProperty('discounts');
    });

    it('previews and sends `coupon: ""` together when an armed gift month is released', async () => {
      dbMock.dbWrite.membershipGift.findFirst.mockResolvedValue({
        id: 'gift_fixture',
        armedCouponId: 'gift_coupon_fixture',
      });

      await change(PRICES.goldMonth, { amount: PREVIEW_DUE, currency: 'usd' });

      expect(stripeFake.invoices.retrieveUpcoming.mock.calls[0][0].coupon).toBe('');
      expect(stripeFake.subscriptions.update.mock.calls[0][1].coupon).toBe('');
    });
  });

  describe('createSubscribeSession — changes it refuses before any write', () => {
    it('refuses a same-tier switch to yearly, which Stripe rejects with the cycle unchanged', async () => {
      wants(PRICES.bronzeYear);

      await expect(change(PRICES.bronzeYear, { amount: 0, currency: 'usd' })).rejects.toThrow(
        PLAN_CHANGE_MESSAGES.interval
      );
      expectNoWrites();
    });

    it('refuses a yearly member a higher tier billed monthly, which would drop the paid year', async () => {
      member({ current: PRICES.bronzeYear });

      await expect(
        change(PRICES.goldMonth, { amount: PREVIEW_DUE, currency: 'usd' })
      ).rejects.toThrow(PLAN_CHANGE_MESSAGES.interval);
      expectNoWrites();
    });

    it('refuses a paused membership and does not resume it', async () => {
      member({ status: 'paused' });

      await expect(
        change(PRICES.goldMonth, { amount: PREVIEW_DUE, currency: 'usd' })
      ).rejects.toThrow(PLAN_CHANGE_MESSAGES.paused);
      expectNoWrites();
    });

    it('refuses a downgrade of a membership set to cancel, which Stripe cannot preview', async () => {
      member({ current: PRICES.goldMonth, cancelAtPeriodEnd: true });
      wants(PRICES.bronzeMonth);

      await expect(change(PRICES.bronzeMonth, { amount: 0, currency: 'usd' })).rejects.toThrow(
        PLAN_CHANGE_MESSAGES.cancelling
      );
      expect(stripeFake.invoices.retrieveUpcoming).not.toHaveBeenCalled();
      expectNoWrites();
    });

    it('sends a member with an unpaid held upgrade to its invoice instead of changing again', async () => {
      member({ pendingUpdate: true });

      await expect(
        change(PRICES.goldMonth, { amount: PREVIEW_DUE, currency: 'usd' })
      ).resolves.toEqual({
        sessionId: null,
        url: 'https://invoice.example.test/pay',
      });
      expectNoWrites();
    });

    it('answers "already in progress" when another plan change holds the lock', async () => {
      redisMock.redis.set.mockResolvedValue(null);

      const error = (await change(PRICES.goldMonth, { amount: PREVIEW_DUE, currency: 'usd' }).catch(
        (e) => e
      )) as TRPCError;

      expect(error.message).toBe(PLAN_CHANGE_MESSAGES.inProgress);
      expectNoWrites();
    });
  });

  describe('createSubscribeSession — the charging update errors', () => {
    const ARMED_GIFT = { id: 'gift_fixture', armedCouponId: 'gift_coupon_fixture' };
    const confirmed = { amount: PREVIEW_DUE, currency: 'usd' };
    const giftReArmed = () =>
      dbMock.dbWrite.membershipGift.update.mock.calls.some(
        ([args]) =>
          (args as { data?: { armedCouponId?: string | null } })?.data?.armedCouponId ===
          ARMED_GIFT.armedCouponId
      );

    beforeEach(() => {
      dbMock.dbWrite.membershipGift.findFirst.mockResolvedValue(ARMED_GIFT);
      stripeFake.subscriptions.update.mockRejectedValue(new Error('Request timed out'));
    });

    it('does not give up on the charging call after 10 s, and retries it idempotently', async () => {
      stripeFake.subscriptions.update.mockResolvedValue({
        id: SUBSCRIPTION_ID,
        pending_update: null,
        latest_invoice: {
          id: 'invoice_new',
          billing_reason: 'subscription_update',
          amount_due: PREVIEW_DUE,
        },
      });

      await change(PRICES.goldMonth, confirmed);

      const options = stripeFake.subscriptions.update.mock.calls[0][2];
      expect(options).not.toHaveProperty('timeout');
      expect(options.maxNetworkRetries).toBeGreaterThan(0);
    });

    it('shows the upgrade as done and keeps the gift released when Stripe applied it anyway', async () => {
      stripeFake.subscriptions.retrieve.mockResolvedValue({
        id: SUBSCRIPTION_ID,
        pending_update: null,
        items: { data: [{ id: ITEM_ID, price: asStripePrice(PRICES.goldMonth) }] },
        latest_invoice: {
          id: 'invoice_new',
          billing_reason: 'subscription_update',
          amount_due: PREVIEW_DUE,
        },
      });

      await expect(change(PRICES.goldMonth, confirmed)).resolves.toEqual({
        sessionId: null,
        url: `/payment/success?cid=${CUSTOMER_ID.slice(-8)}`,
      });
      expect(giftReArmed()).toBe(false);
      expect(mismatchLogs()).toHaveLength(0);
    });

    it('sends the member to the invoice when Stripe applied it as a held upgrade', async () => {
      stripeFake.subscriptions.retrieve.mockResolvedValue({
        id: SUBSCRIPTION_ID,
        pending_update: {
          expires_at: 1,
          subscription_items: [{ price: asStripePrice(PRICES.goldMonth) }],
        },
        items: { data: [{ id: ITEM_ID, price: asStripePrice(PRICES.bronzeMonth) }] },
        latest_invoice: {
          id: 'invoice_new',
          billing_reason: 'subscription_update',
          amount_due: PREVIEW_DUE,
          hosted_invoice_url: 'https://invoice.example.test/held',
        },
      });

      await expect(change(PRICES.goldMonth, confirmed)).resolves.toEqual({
        sessionId: null,
        url: 'https://invoice.example.test/held',
      });
      expect(giftReArmed()).toBe(false);
    });

    it('re-arms the gift and passes the error on when the plan is still the old one', async () => {
      stripeFake.subscriptions.retrieve.mockResolvedValue({
        id: SUBSCRIPTION_ID,
        pending_update: null,
        items: { data: [{ id: ITEM_ID, price: asStripePrice(PRICES.bronzeMonth) }] },
        latest_invoice: OLD_INVOICE,
      });

      await expect(change(PRICES.goldMonth, confirmed)).rejects.toThrow('Request timed out');
      expect(giftReArmed()).toBe(true);
    });

    it('re-arms nothing and says it cannot confirm when the read-back fails too', async () => {
      stripeFake.subscriptions.retrieve.mockRejectedValue(new Error('Stripe unreachable'));

      await expect(change(PRICES.goldMonth, confirmed)).rejects.toThrow(
        PLAN_CHANGE_MESSAGES.outcomeUnknown
      );
      expect(giftReArmed()).toBe(false);
    });
  });

  describe('createSubscribeSession — the charge is checked against what was confirmed', () => {
    it('logs a mismatch when the invoice the update created differs from the confirmed amount', async () => {
      stripeFake.subscriptions.update.mockResolvedValue({
        id: SUBSCRIPTION_ID,
        pending_update: null,
        latest_invoice: {
          id: 'invoice_new',
          billing_reason: 'subscription_update',
          amount_due: 6000,
        },
      });

      await change(PRICES.goldMonth, { amount: PREVIEW_DUE, currency: 'usd' });

      expect(mismatchLogs()).toHaveLength(1);
      expect(mismatchLogs()[0][0].payload).toMatchObject({
        charged: 6000,
        confirmedAmountDue: PREVIEW_DUE,
      });
    });

    it('logs nothing for a downgrade whose latest invoice is still the earlier cycle’s', async () => {
      member({ current: PRICES.goldMonth });
      wants(PRICES.bronzeMonth);
      stripeFake.subscriptions.update.mockResolvedValue({
        id: SUBSCRIPTION_ID,
        pending_update: null,
        latest_invoice: OLD_INVOICE,
      });

      await expect(
        change(PRICES.bronzeMonth, { amount: 0, currency: 'usd' })
      ).resolves.toMatchObject({
        url: '/user/membership?downgraded=true&tier=bronze',
      });
      expect(stripeFake.subscriptions.update.mock.calls[0][1].billing_cycle_anchor).toBe(
        'unchanged'
      );
      expect(mismatchLogs()).toHaveLength(0);
    });
  });

  describe('previewSubscriptionChange', () => {
    it('shows a same-interval downgrade as nothing today and the new price at the next renewal', async () => {
      member({ current: PRICES.goldMonth });
      wants(PRICES.bronzeMonth);
      stripeFake.invoices.retrieveUpcoming.mockResolvedValue({
        currency: 'usd',
        amount_due: 1000,
        total: 1000,
        subtotal: 1000,
        lines: { data: [] },
        total_discount_amounts: [],
        period_end: 1_900_000_000,
        next_payment_attempt: 1_900_000_100,
      });

      await expect(
        previewSubscriptionChange({
          priceId: PRICES.bronzeMonth.id,
          customerId: CUSTOMER_ID,
          userId: USER.id,
        })
      ).resolves.toMatchObject({
        kind: 'change',
        chargedToday: 0,
        renewal: { amount: 1000, date: 1_900_000_100 },
      });
    });

    it('tells a member set to cancel to resume before downgrading', async () => {
      member({ current: PRICES.goldMonth, cancelAtPeriodEnd: true });
      wants(PRICES.bronzeMonth);

      await expect(
        previewSubscriptionChange({
          priceId: PRICES.bronzeMonth.id,
          customerId: CUSTOMER_ID,
          userId: USER.id,
        })
      ).rejects.toThrow(PLAN_CHANGE_MESSAGES.cancelling);
      expect(stripeFake.invoices.retrieveUpcoming).not.toHaveBeenCalled();
    });

    it('CONTROL: still previews an upgrade for a member set to cancel', async () => {
      member({ cancelAtPeriodEnd: true });
      wants(PRICES.goldMonth);

      await expect(
        previewSubscriptionChange({
          priceId: PRICES.goldMonth.id,
          customerId: CUSTOMER_ID,
          userId: USER.id,
        })
      ).resolves.toMatchObject({ kind: 'change', chargedToday: PREVIEW_DUE });
    });

    it('projects a forever coupon onto the renewal but not a once coupon', async () => {
      const RENEWAL = 2_000_000_000;
      const discount = (duration: string, amount: number) => ({
        amount,
        discount: { coupon: { duration }, end: null },
      });
      stripeFake.invoices.retrieveUpcoming.mockResolvedValue({
        currency: 'usd',
        amount_due: 2500,
        total: 2500,
        subtotal: 5000,
        lines: {
          data: [{ price: { id: PRICES.goldMonth.id }, amount: 5000, period: { end: RENEWAL } }],
        },
        total_discount_amounts: [discount('forever', 1250), discount('once', 1250)],
        period_end: RENEWAL,
        next_payment_attempt: RENEWAL,
      });

      await expect(
        previewSubscriptionChange({
          priceId: PRICES.goldMonth.id,
          customerId: CUSTOMER_ID,
          userId: USER.id,
        })
      ).resolves.toMatchObject({
        chargedToday: 2500,
        renewal: { amount: 3750, date: RENEWAL },
      });
    });
  });
});
