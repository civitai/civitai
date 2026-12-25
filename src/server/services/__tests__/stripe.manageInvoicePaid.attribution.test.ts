import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stripe } from 'stripe';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * W3 flow C — manageInvoicePaid attribution-gating coverage (🟡-1 + 🟡-2).
 *
 * The NEW subscription-attribution write (recordSubscriptionAttribution) must
 * fire ONLY for billing_reason IN (subscription_create, subscription_cycle)
 * and ONLY when the resolved gross (amount_paid ?? total) is > 0:
 *
 *   - subscription_update (mid-cycle upgrade PRORATION invoice) → NO row.
 *     The proration delta and the period's subscription_cycle invoice are
 *     DISTINCT invoice_ids over overlapping value; attributing both would
 *     over-accrue. Proration is NOT separately attributed.
 *   - subscription_cycle (renewal) → row written (renewals-pay).
 *   - subscription_create (first invoice) → row written.
 *   - amount_paid == 0 (proration covered by credit) → no row (no new money).
 *
 * The buzz grant / recordMembershipPaymentReward / ref_code logic is LEFT
 * firing for subscription_update — only the attribution write is gated. We
 * assert createBuzzTransaction still fires on subscription_update to lock that
 * in (no regression of the existing renewals-pay / upgrade Buzz grant).
 *
 * Every module boundary manageInvoicePaid touches is mocked so the test stays
 * in-process and deterministic; the real code under test is the gate itself.
 */

const {
  mockCreateBuzzTransaction,
  mockGetServerStripe,
  mockRecordSubscriptionAttribution,
  mockRecordMembershipPaymentReward,
  mockBindReferralCodeForUser,
  mockInvalidateSubscriptionCaches,
} = vi.hoisted(() => ({
  mockCreateBuzzTransaction: vi.fn(),
  mockGetServerStripe: vi.fn(),
  mockRecordSubscriptionAttribution: vi.fn(),
  mockRecordMembershipPaymentReward: vi.fn(),
  mockBindReferralCodeForUser: vi.fn(),
  mockInvalidateSubscriptionCaches: vi.fn(),
}));

// The db and logging clients come from the canonical shared mocks. `dbRead` and
// `dbWrite` stay distinct, as the two-object mock this replaces already had, so
// the product read and the user/purchase writes keep naming their own tier.
//
// The direct logging mock is gone with no local to replace it: nothing here
// asserts on `logToAxiom`, it was mocked only to keep the I/O out, and the
// canonical registration in src/__tests__/setup.ts already does that.
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

vi.mock('~/server/utils/errorHandling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/server/utils/errorHandling')>();
  return {
    ...actual,
    handleLogError: vi.fn(),
    // run the fn once, no retry loop in tests
    withRetries: (fn: () => Promise<unknown>) => fn(),
  };
});
vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: (...args: unknown[]) => mockCreateBuzzTransaction(...args),
  completeStripeBuzzTransaction: vi.fn(),
  getMultipliersForUser: vi.fn(),
}));
vi.mock('~/server/utils/get-server-stripe', () => ({
  getServerStripe: (...args: unknown[]) => mockGetServerStripe(...args),
}));
// vault.service is imported by stripe.service (getOrCreateVault) but unused by
// manageInvoicePaid; mock it to cut the transitive common.service → caches →
// selectors → Prisma.validator import chain that crashes under the copied
// .prisma/client in this worktree.
vi.mock('~/server/services/vault.service', () => ({
  getOrCreateVault: vi.fn(),
}));
vi.mock('~/server/services/referral.service', () => ({
  bindReferralCodeForUser: (...args: unknown[]) => mockBindReferralCodeForUser(...args),
  recordMembershipPaymentReward: (...args: unknown[]) => mockRecordMembershipPaymentReward(...args),
}));
vi.mock('~/server/services/blocks/buzz-attribution.service', () => ({
  recordSubscriptionAttribution: (...args: unknown[]) => mockRecordSubscriptionAttribution(...args),
}));
vi.mock('~/server/utils/subscription.utils', () => ({
  invalidateSubscriptionCaches: (...args: unknown[]) => mockInvalidateSubscriptionCaches(...args),
}));
vi.mock('~/server/prom/client', () => ({
  userUpdateCounter: { inc: vi.fn() },
}));

import { manageInvoicePaid, upsertSubscription } from '../stripe.service';
import { encodeAttributionMetadata } from '~/server/schema/blocks/attribution.schema';

const USER_ID = 100;
const CUSTOMER_ID = 'cus_test';
const PRODUCT_ID = 'prod_tier';
const PRICE_ID = 'price_tier';
const APP_ID = 'app_real';
const APP_BLOCK_ID = 'apb_real';

// A valid server-derived attribution bag (already FIN-1 validated upstream).
const ATTRIBUTION_BAG = encodeAttributionMetadata({
  appId: APP_ID,
  appBlockId: APP_BLOCK_ID,
  blockInstanceId: 'bus_view_abc',
  scope: 'viewer_personal',
  modelId: 555,
  slotId: 'model.sidebar_top',
})!;

function fakeInvoice(over: Partial<Stripe.Invoice> = {}): Stripe.Invoice {
  return {
    id: 'in_test',
    customer: CUSTOMER_ID,
    status: 'paid',
    subscription: 'sub_xyz',
    billing_reason: 'subscription_cycle',
    amount_paid: 1000,
    total: 1000,
    payment_intent: 'pi_test',
    charge: undefined,
    subscription_details: { metadata: { ...ATTRIBUTION_BAG } },
    lines: {
      data: [
        {
          price: { id: PRICE_ID, product: PRODUCT_ID },
          amount: 1000,
          proration: false,
          period: { start: 1_700_000_000, end: 1_702_592_000 },
        },
      ],
    },
    ...over,
  } as unknown as Stripe.Invoice;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDbWrite.user.findUniqueOrThrow.mockResolvedValue({ id: USER_ID, customerId: CUSTOMER_ID });
  mockDbWrite.user.update.mockResolvedValue({});
  mockDbWrite.purchase.createMany.mockResolvedValue({ count: 1 });
  mockDbRead.product.findMany.mockResolvedValue([
    {
      id: PRODUCT_ID,
      // env.TIER_METADATA_KEY drives the membership filter. The default key is
      // 'tier' (see env/server). monthlyBuzz/buzzType/tier feed the grant.
      metadata: { tier: 'gold', monthlyBuzz: 5000, buzzType: 'yellow' },
    },
  ]);
  mockCreateBuzzTransaction.mockResolvedValue({});
  mockRecordMembershipPaymentReward.mockResolvedValue({});
  mockBindReferralCodeForUser.mockResolvedValue({});
  mockRecordSubscriptionAttribution.mockResolvedValue({});
  mockInvalidateSubscriptionCaches.mockResolvedValue(undefined);
  // No charge → fee fetch is skipped (best-effort 0 fee); stripe client unused
  // on the happy attribution path, but the ref_code fallback may call it.
  mockGetServerStripe.mockResolvedValue({
    checkout: { sessions: { list: vi.fn().mockResolvedValue({ data: [] }) } },
    charges: { retrieve: vi.fn() },
  });
});

describe('manageInvoicePaid — subscription attribution gating (🟡-1 proration)', () => {
  it('subscription_update (proration) invoice → NO attribution row', async () => {
    await manageInvoicePaid(fakeInvoice({ billing_reason: 'subscription_update' }));
    expect(mockRecordSubscriptionAttribution).not.toHaveBeenCalled();
    // …but the existing upgrade Buzz grant + membership reward STILL fire.
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
    expect(mockRecordMembershipPaymentReward).toHaveBeenCalledTimes(1);
  });

  it('subscription_cycle (renewal) invoice → attribution row written (renewals-pay)', async () => {
    await manageInvoicePaid(fakeInvoice({ billing_reason: 'subscription_cycle' }));
    expect(mockRecordSubscriptionAttribution).toHaveBeenCalledTimes(1);
    const arg = mockRecordSubscriptionAttribution.mock.calls[0][0];
    expect(arg.invoiceId).toBe('in_test');
    expect(arg.billingReason).toBe('subscription_cycle');
    expect(arg.usdAmountCents).toBe(1000);
    expect(arg.attribution.appId).toBe(APP_ID);
  });

  it('subscription_create (first) invoice → attribution row written', async () => {
    await manageInvoicePaid(fakeInvoice({ billing_reason: 'subscription_create' }));
    expect(mockRecordSubscriptionAttribution).toHaveBeenCalledTimes(1);
    expect(mockRecordSubscriptionAttribution.mock.calls[0][0].billingReason).toBe(
      'subscription_create'
    );
  });
});

describe('manageInvoicePaid — zero-gross skip (🟡-2)', () => {
  it('amount_paid == 0 invoice → no attribution row', async () => {
    await manageInvoicePaid(
      fakeInvoice({ billing_reason: 'subscription_cycle', amount_paid: 0, total: 0 })
    );
    expect(mockRecordSubscriptionAttribution).not.toHaveBeenCalled();
  });

  it('amount_paid == 0 but total > 0 → still no row (amount_paid is the basis)', async () => {
    await manageInvoicePaid(
      fakeInvoice({ billing_reason: 'subscription_cycle', amount_paid: 0, total: 999 })
    );
    expect(mockRecordSubscriptionAttribution).not.toHaveBeenCalled();
  });
});

describe('manageInvoicePaid — attribution write payload (no regression)', () => {
  it('passes the resolved gross (amount_paid) as usdAmountCents', async () => {
    await manageInvoicePaid(
      fakeInvoice({ billing_reason: 'subscription_cycle', amount_paid: 1499, total: 1499 })
    );
    expect(mockRecordSubscriptionAttribution.mock.calls[0][0].usdAmountCents).toBe(1499);
  });

  it('no block metadata on the invoice → no attribution row (un-attributed membership)', async () => {
    await manageInvoicePaid(
      fakeInvoice({
        billing_reason: 'subscription_cycle',
        subscription_details: { metadata: {} },
      } as Partial<Stripe.Invoice>)
    );
    expect(mockRecordSubscriptionAttribution).not.toHaveBeenCalled();
    // Membership still provisioned.
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('manageInvoicePaid — Checkout-Session race fallback is scoped to subscription_create', () => {
  // Returns a stripe-client mock whose checkout.sessions.list is a tracked spy
  // resolving to `sessionMeta`, so a test can assert whether the fallback ran.
  function stripeClientWithSession(sessionMeta: Record<string, string> | undefined) {
    const list = vi
      .fn()
      .mockResolvedValue({ data: sessionMeta ? [{ metadata: sessionMeta }] : [] });
    mockGetServerStripe.mockResolvedValue({
      checkout: { sessions: { list } },
      charges: { retrieve: vi.fn() },
    });
    return list;
  }

  it('subscription_create with empty subscription metadata → falls back to the Checkout Session (race preserved)', async () => {
    const list = stripeClientWithSession({ ...ATTRIBUTION_BAG });
    await manageInvoicePaid(
      fakeInvoice({
        billing_reason: 'subscription_create',
        subscription_details: { metadata: {} },
      } as Partial<Stripe.Invoice>)
    );
    // The attribution race fallback fires for the FIRST invoice and recovers
    // the block attribution from the parent Checkout Session.
    expect(mockRecordSubscriptionAttribution).toHaveBeenCalledTimes(1);
    expect(mockRecordSubscriptionAttribution.mock.calls[0][0].attribution.appId).toBe(APP_ID);
    // Two list calls here: the unrelated ref_code fallback (no ref_code present)
    // AND the attribution fallback. The cycle test below shows the attribution
    // one is gone on renewals — i.e. exactly one fewer call.
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('subscription_cycle with empty subscription metadata → attribution fallback is skipped (trim)', async () => {
    const list = stripeClientWithSession({ ...ATTRIBUTION_BAG });
    await manageInvoicePaid(
      fakeInvoice({
        billing_reason: 'subscription_cycle',
        subscription_details: { metadata: {} },
      } as Partial<Stripe.Invoice>)
    );
    // A real block renewal always carries the block keys (copied onto the
    // subscription at creation), so an empty-metadata renewal genuinely has no
    // attribution. The trim skips the Checkout-Session lookup → NO row recovered
    // even though the session DID have block metadata.
    expect(mockRecordSubscriptionAttribution).not.toHaveBeenCalled();
    // Only ONE list call remains: the pre-existing ref_code fallback. The
    // attribution fallback's extra round-trip is trimmed on renewals (was 2 in
    // the create case above).
    expect(list).toHaveBeenCalledTimes(1);
    // Membership still provisioned.
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('manageInvoicePaid — Basil invoice fields (parent.subscription_details)', () => {
  const basilParent = (subscription: string, metadata: Record<string, unknown> = {}) => ({
    parent: {
      type: 'subscription_details',
      subscription_details: { subscription, metadata },
    },
    subscription: undefined,
    subscription_details: undefined,
  });

  it('reads subscription and metadata from invoice.parent.subscription_details', async () => {
    await manageInvoicePaid(
      fakeInvoice({
        billing_reason: 'subscription_cycle',
        ...basilParent('sub_basil', { ...ATTRIBUTION_BAG, ref_code: 'BASILREF' }),
      } as Partial<Stripe.Invoice>)
    );

    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
    expect(mockBindReferralCodeForUser).toHaveBeenCalledWith(USER_ID, 'BASILREF');
    expect(mockRecordSubscriptionAttribution).toHaveBeenCalledTimes(1);
    expect(mockRecordSubscriptionAttribution.mock.calls[0][0].subscriptionId).toBe('sub_basil');
    expect(mockRecordSubscriptionAttribution.mock.calls[0][0].attribution.appId).toBe(APP_ID);
  });

  it('uses parent.subscription_details.subscription for the Checkout Session fallback', async () => {
    const list = vi.fn().mockResolvedValue({
      data: [
        {
          metadata: { ...ATTRIBUTION_BAG },
          custom_fields: [{ key: 'ref_code', text: { value: ' basref ' } }],
        },
      ],
    });
    mockGetServerStripe.mockResolvedValue({
      checkout: { sessions: { list } },
      charges: { retrieve: vi.fn() },
    });

    await manageInvoicePaid(
      fakeInvoice({
        billing_reason: 'subscription_create',
        ...basilParent('sub_basil', {}),
      } as Partial<Stripe.Invoice>)
    );

    expect(mockBindReferralCodeForUser).toHaveBeenCalledWith(USER_ID, 'BASREF');
    expect(mockRecordSubscriptionAttribution).toHaveBeenCalledTimes(1);
    expect(list.mock.calls.map(([args]) => args.subscription)).toEqual(['sub_basil', 'sub_basil']);
  });
});

describe('manageInvoicePaid — membership bonus needs a billed month', () => {
  const planLine = (amount: number, proration = false) => ({
    price: { id: PRICE_ID, product: PRODUCT_ID },
    amount,
    proration,
  });
  const trialPush = {
    billing_reason: 'subscription_update',
    amount_paid: 0,
    total: 0,
    total_discount_amounts: [],
    discount: null,
    lines: { data: [planLine(0)] },
  } as unknown as Partial<Stripe.Invoice>;

  it('a trial_end push ($0, nothing discounted) grants no membership bonus', async () => {
    await manageInvoicePaid(fakeInvoice(trialPush));
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(0);
  });

  it('a trial_end push pays the referrer no membership reward', async () => {
    await manageInvoicePaid(fakeInvoice(trialPush));
    expect(mockRecordMembershipPaymentReward).toHaveBeenCalledTimes(0);
  });

  it('a gifted month ($0 because a 100%-off coupon took the full price) keeps the bonus', async () => {
    await manageInvoicePaid(
      fakeInvoice({
        billing_reason: 'subscription_cycle',
        amount_paid: 0,
        total: 0,
        discount: { coupon: { id: 'gift_gift_1_m1', percent_off: 100 } },
        total_discount_amounts: [{ amount: 1000, discount: 'di_gift' }],
      } as unknown as Partial<Stripe.Invoice>)
    );
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
    expect(mockCreateBuzzTransaction.mock.calls[0][0].amount).toBe(5000);
    expect(mockRecordMembershipPaymentReward).toHaveBeenCalledTimes(1);
  });

  // The Buzz service dedupes on externalTransactionId; this pins that the key is the invoice, so a
  // redelivered invoice repeats it and a re-minted residual's first invoice does not.
  it('uses the invoice id as the bonus idempotency key', async () => {
    const gifted = (id: string, subscription: string) =>
      fakeInvoice({
        id,
        subscription,
        billing_reason: 'subscription_create',
        amount_paid: 0,
        total: 0,
      } as unknown as Partial<Stripe.Invoice>);
    await manageInvoicePaid(gifted('in_month_1', 'sub_first'));
    await manageInvoicePaid(gifted('in_month_1', 'sub_first'));
    await manageInvoicePaid(gifted('in_remint_month_2', 'sub_remint'));

    const keys = mockCreateBuzzTransaction.mock.calls.map(([tx]) => tx.externalTransactionId);
    expect(keys).toEqual(['in_month_1', 'in_month_1', 'in_remint_month_2']);
  });

  it('a renewal paid from customer balance (amount_paid 0, total > 0) keeps the bonus', async () => {
    await manageInvoicePaid(fakeInvoice({ amount_paid: 0, total: 1000 }));
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
    expect(mockRecordMembershipPaymentReward).toHaveBeenCalledTimes(1);
  });

  it('a renewal whose proration credit takes the total below zero keeps the bonus', async () => {
    await manageInvoicePaid(
      fakeInvoice({
        amount_paid: 0,
        total: -1500,
        lines: { data: [planLine(1000), planLine(-2500, true)] },
      } as unknown as Partial<Stripe.Invoice>)
    );
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
  });

  it('a plan switch invoice grants the renewed plan, whichever tier product sorts first', async () => {
    mockDbRead.product.findMany.mockResolvedValue([
      { id: 'prod_bronze', metadata: { tier: 'bronze', monthlyBuzz: 1000, buzzType: 'yellow' } },
      { id: PRODUCT_ID, metadata: { tier: 'gold', monthlyBuzz: 5000, buzzType: 'yellow' } },
    ]);
    const bronzeCredit = {
      price: { id: 'price_bronze', product: 'prod_bronze' },
      amount: -500,
      proration: true,
    };
    await manageInvoicePaid(
      fakeInvoice({
        total: 4700,
        amount_paid: 4700,
        lines: { data: [bronzeCredit, planLine(200, true), planLine(5000)] },
      } as unknown as Partial<Stripe.Invoice>)
    );
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
    expect(mockCreateBuzzTransaction.mock.calls[0][0].amount).toBe(5000);
    expect(mockRecordMembershipPaymentReward.mock.calls[0][0].tier).toBe('gold');
  });

  // Support: a proration-only invoice (a mid-cycle plan change invoiced at once) used to grant a
  // full month's bonus. It sells no month, so it grants nothing.
  it('a proration-only invoice grants no bonus and writes no attribution', async () => {
    await manageInvoicePaid(
      fakeInvoice({
        total: 700,
        amount_paid: 700,
        lines: { data: [planLine(700, true)] },
      } as unknown as Partial<Stripe.Invoice>)
    );
    expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(0);
    expect(mockRecordSubscriptionAttribution).toHaveBeenCalledTimes(0);
  });
});

describe('upsertSubscription — subscription period fields', () => {
  const SUB_ID = 'sub_basil';
  const PERIOD_START = 1_700_000_100;
  const PERIOD_END = 1_700_002_500;
  const basilSubscription = () =>
    ({
      id: SUB_ID,
      customer: CUSTOMER_ID,
      status: 'past_due',
      metadata: {},
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      created: 1_700_000_000,
      ended_at: null,
      items: {
        data: [
          {
            price: { id: PRICE_ID, product: PRODUCT_ID },
            current_period_start: PERIOD_START,
            current_period_end: PERIOD_END,
          },
        ],
      },
    } as unknown as Stripe.Subscription);

  beforeEach(() => {
    mockDbWrite.user.findFirst.mockResolvedValue({
      id: USER_ID,
      customerId: CUSTOMER_ID,
      subscriptions: [],
    });
    mockDbRead.product.findFirst.mockResolvedValue({
      id: PRODUCT_ID,
      metadata: { buzzType: 'green' },
    });
    mockDbWrite.customerSubscription.upsert.mockResolvedValue({});
  });

  it('reads Basil period bounds from the subscription item', async () => {
    await upsertSubscription(
      basilSubscription(),
      CUSTOMER_ID,
      new Date('2026-01-01T00:00:00Z'),
      'customer.subscription.created'
    );

    const data = mockDbWrite.customerSubscription.upsert.mock.calls[0][0].create;
    expect(data.currentPeriodStart).toEqual(new Date(PERIOD_START * 1000));
    expect(data.currentPeriodEnd).toEqual(new Date(PERIOD_END * 1000));
  });

  it('still reads pre-Basil period bounds from the subscription', async () => {
    const subscription = {
      ...basilSubscription(),
      current_period_start: PERIOD_START,
      current_period_end: PERIOD_END,
      items: { data: [{ price: { id: PRICE_ID, product: PRODUCT_ID } }] },
    } as unknown as Stripe.Subscription;

    await upsertSubscription(
      subscription,
      CUSTOMER_ID,
      new Date('2026-01-01T00:00:00Z'),
      'customer.subscription.created'
    );

    const data = mockDbWrite.customerSubscription.upsert.mock.calls[0][0].create;
    expect(data.currentPeriodStart).toEqual(new Date(PERIOD_START * 1000));
    expect(data.currentPeriodEnd).toEqual(new Date(PERIOD_END * 1000));
  });
});
