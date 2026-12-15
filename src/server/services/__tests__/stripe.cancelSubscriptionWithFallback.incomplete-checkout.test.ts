import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as SubscriptionUtils from '~/server/utils/subscription.utils';

/**
 * A declined first payment leaves the subscription `incomplete` with its Checkout Session open,
 * and Stripe refuses to delete a subscription in that state. The member then could not cancel at
 * all: the request failed and the incomplete subscription stayed.
 */

const { stripe, invalidateSubscriptionCaches } = vi.hoisted(() => ({
  stripe: {
    subscriptions: { list: vi.fn(), del: vi.fn(), retrieve: vi.fn(), update: vi.fn() },
    customers: { retrieve: vi.fn() },
    invoices: { voidInvoice: vi.fn() },
    prices: { retrieve: vi.fn(), list: vi.fn() },
    billingPortal: { sessions: { create: vi.fn() } },
    checkout: { sessions: { list: vi.fn(), expire: vi.fn(), create: vi.fn() } },
  },
  invalidateSubscriptionCaches: vi.fn(),
}));

vi.mock('~/server/utils/get-server-stripe', () => ({ getServerStripe: async () => stripe }));
vi.mock('~/server/utils/subscription.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof SubscriptionUtils>()),
  invalidateSubscriptionCaches,
}));

import {
  cancelSubscription,
  cancelSubscriptionWithFallback,
  createSubscribeSession,
  upsertSubscription,
} from '~/server/services/stripe.service';

const USER_ID = 42;
const SUB_ID = 'sub_incomplete';
const row = dbMock.dbWrite.customerSubscription;

const openCheckoutRefusal = () =>
  Object.assign(
    new Error(
      'You cannot cancel a subscription with an active checkout session. Expire the checkout session instead.'
    ),
    { rawType: 'invalid_request_error' }
  );

const cancel = () => cancelSubscriptionWithFallback({ customerId: 'cus_1', userId: USER_ID });
// The direct path (GDPR scrub) has no member tolerance: it must surface Stripe's own error.
const cancelDirect = () => cancelSubscription({ subscriptionId: SUB_ID });
const incomplete = {
  id: SUB_ID,
  status: 'incomplete',
  customer: 'cus_1',
  latest_invoice: 'in_first',
};

beforeEach(() => {
  vi.resetAllMocks();
  // The portal flow fails, so the direct-cancel fallback runs.
  stripe.subscriptions.list.mockResolvedValue({ data: [{ id: SUB_ID, status: 'incomplete' }] });
  stripe.billingPortal.sessions.create.mockRejectedValue(new Error('portal failed'));
  stripe.checkout.sessions.list.mockResolvedValue({ data: [] });
  stripe.checkout.sessions.expire.mockResolvedValue({});
  stripe.subscriptions.retrieve.mockResolvedValue(incomplete);
  row.findFirst.mockResolvedValue({ id: SUB_ID });
  row.delete.mockResolvedValue({ id: SUB_ID });
});

describe('cancelSubscriptionWithFallback — incomplete subscription with an open checkout', () => {
  it('expires the open session, deletes the subscription, and drops our row', async () => {
    stripe.subscriptions.del.mockRejectedValueOnce(openCheckoutRefusal()).mockResolvedValue({});
    stripe.checkout.sessions.list.mockResolvedValue({
      data: [
        { id: 'cs_old', status: 'expired', mode: 'subscription', subscription: SUB_ID },
        // An open session for a different subscription is never ours to expire.
        { id: 'cs_other', status: 'open', mode: 'subscription', subscription: 'sub_other' },
        { id: 'cs_open', status: 'open', mode: 'subscription', subscription: SUB_ID },
      ],
    });

    await expect(cancel()).resolves.toEqual({ type: 'direct' });

    expect(stripe.checkout.sessions.list).toHaveBeenCalledWith(
      { customer: 'cus_1', limit: 100 },
      undefined
    );
    expect(stripe.checkout.sessions.expire.mock.calls).toEqual([['cs_open', {}, undefined]]);
    expect(stripe.subscriptions.del).toHaveBeenCalledTimes(2);
    expect(row.delete).toHaveBeenCalledWith({ where: { id: SUB_ID } });
    expect(invalidateSubscriptionCaches).toHaveBeenCalledWith(USER_ID);
  });

  it('succeeds when expiring the session already ended the subscription', async () => {
    stripe.subscriptions.del.mockRejectedValue(openCheckoutRefusal());
    stripe.checkout.sessions.list.mockResolvedValue({
      data: [{ id: 'cs_open', status: 'open', mode: 'subscription', subscription: SUB_ID }],
    });
    stripe.subscriptions.retrieve
      .mockResolvedValueOnce(incomplete)
      .mockResolvedValue({ id: SUB_ID, status: 'incomplete_expired' });

    await expect(cancel()).resolves.toEqual({ type: 'direct' });
    expect(row.delete).toHaveBeenCalledWith({ where: { id: SUB_ID } });
  });

  it("expires the customer's open session that no subscription is linked to", async () => {
    // The production case: the subscription's own session had already expired, yet Stripe kept
    // refusing; the customer's only open session was an earlier one with no subscription.
    stripe.subscriptions.del.mockRejectedValueOnce(openCheckoutRefusal()).mockResolvedValue({});
    stripe.checkout.sessions.list.mockResolvedValue({
      data: [
        { id: 'cs_own', status: 'expired', mode: 'subscription', subscription: SUB_ID },
        { id: 'cs_stray', status: 'open', mode: 'subscription', subscription: null },
        // A one-off purchase checkout is never ours to expire.
        { id: 'cs_buzz', status: 'open', mode: 'payment', subscription: null },
      ],
    });

    await expect(cancel()).resolves.toEqual({ type: 'direct' });
    expect(stripe.checkout.sessions.expire.mock.calls).toEqual([['cs_stray', {}, undefined]]);
    expect(row.delete).toHaveBeenCalledWith({ where: { id: SUB_ID } });
  });

  it('voids the unpaid first invoice when Stripe keeps refusing, and cancels', async () => {
    // Voiding ends the subscription and leaves no invoice that could still be paid.
    stripe.subscriptions.del.mockRejectedValue(openCheckoutRefusal());
    stripe.checkout.sessions.list.mockResolvedValue({
      data: [{ id: 'cs_own', status: 'expired', mode: 'subscription', subscription: SUB_ID }],
    });

    await expect(cancel()).resolves.toEqual({ type: 'direct' });
    expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith('in_first');
    expect(row.delete).toHaveBeenCalledWith({ where: { id: SUB_ID } });
  });

  it('a failed void fails the cancel and keeps our row', async () => {
    stripe.subscriptions.del.mockRejectedValue(openCheckoutRefusal());
    stripe.invoices.voidInvoice.mockRejectedValue(new Error('invoice is paid'));

    await expect(cancel()).rejects.toThrow('invoice is paid');
    expect(row.delete).not.toHaveBeenCalled();
  });

  it('a network error on an incomplete subscription fails the cancel: nothing is voided', async () => {
    stripe.subscriptions.del.mockRejectedValue(
      Object.assign(new Error('connection reset'), { type: 'StripeConnectionError' })
    );

    await expect(cancel()).rejects.toThrow('connection reset');
    expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
    expect(row.delete).not.toHaveBeenCalled();
  });

  it('still fails, keeping our row, when the refused subscription is no longer incomplete', async () => {
    stripe.subscriptions.del.mockRejectedValue(openCheckoutRefusal());
    stripe.checkout.sessions.list.mockResolvedValue({
      data: [{ id: 'cs_open', status: 'open', mode: 'subscription', subscription: SUB_ID }],
    });
    stripe.subscriptions.retrieve
      .mockResolvedValueOnce(incomplete)
      .mockResolvedValue({ id: SUB_ID, status: 'active' });

    await expect(cancel()).rejects.toThrow('active checkout session');
    expect(row.delete).not.toHaveBeenCalled();
  });
});

describe('cancelSubscriptionWithFallback — the guards around the expire', () => {
  it('a failed expire (the member just paid) stops the cancel: no second delete, no success', async () => {
    // Expiring a session that completed a moment ago fails. Swallowing that failure would delete
    // a subscription the member has just paid for.
    stripe.subscriptions.del.mockRejectedValueOnce(openCheckoutRefusal()).mockResolvedValue({});
    stripe.checkout.sessions.list.mockResolvedValue({
      data: [{ id: 'cs_open', status: 'open', mode: 'subscription', subscription: SUB_ID }],
    });
    stripe.checkout.sessions.expire.mockRejectedValue(
      new Error('This Checkout Session is already complete')
    );
    stripe.subscriptions.retrieve
      .mockResolvedValueOnce(incomplete)
      .mockResolvedValue({ id: SUB_ID, status: 'active' });

    await expect(cancel()).rejects.toThrow('already complete');
    expect(stripe.subscriptions.del).toHaveBeenCalledTimes(1);
    expect(row.delete).not.toHaveBeenCalled();
  });

  it('a paid subscription refused for any reason never has sessions looked up', async () => {
    stripe.subscriptions.del.mockRejectedValue(openCheckoutRefusal());
    stripe.subscriptions.retrieve.mockResolvedValue({ ...incomplete, status: 'past_due' });

    await expect(cancelDirect()).rejects.toThrow('active checkout session');
    expect(stripe.checkout.sessions.list).not.toHaveBeenCalled();
  });

  it('a failed session lookup surfaces the ORIGINAL refusal, not the lookup error', async () => {
    const refusal = openCheckoutRefusal();
    stripe.subscriptions.del.mockRejectedValue(refusal);
    stripe.checkout.sessions.list.mockRejectedValue(new Error('list failed'));

    await expect(cancelDirect()).rejects.toBe(refusal);
    expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
    expect(stripe.subscriptions.del).toHaveBeenCalledTimes(1);
  });
});

describe('cancelSubscriptionWithFallback — controls: paths without an open checkout are unchanged', () => {
  it('an active subscription is deleted once, and no checkout session is looked up or expired', async () => {
    stripe.subscriptions.del.mockResolvedValue({ id: SUB_ID, status: 'canceled' });

    await expect(cancel()).resolves.toEqual({ type: 'direct' });

    // DECISION: the options argument stays undefined, never `{}`. The real stripe-node rejects an
    // empty options object ("Stripe: Unknown arguments") before sending, which this mock would not.
    expect(stripe.subscriptions.del).toHaveBeenCalledTimes(1);
    expect(stripe.subscriptions.del.mock.calls[0][0]).toBe(SUB_ID);
    expect(stripe.subscriptions.del.mock.calls[0][2]).not.toEqual({});
    expect(stripe.checkout.sessions.list).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
  });

  it('a refusal with no open session rethrows the original error and expires nothing', async () => {
    const refusal = Object.assign(new Error('some other refusal'), {
      rawType: 'invalid_request_error',
    });
    stripe.subscriptions.del.mockRejectedValue(refusal);
    stripe.checkout.sessions.list.mockResolvedValue({
      data: [{ id: 'cs_done', status: 'complete', mode: 'subscription', subscription: SUB_ID }],
    });

    await expect(cancelDirect()).rejects.toBe(refusal);
    expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
    expect(stripe.subscriptions.del).toHaveBeenCalledTimes(1);
  });

  it('a non-request error (network, auth) never looks for sessions', async () => {
    stripe.subscriptions.del.mockRejectedValue(
      Object.assign(new Error('connection reset'), { type: 'StripeConnectionError' })
    );

    await expect(cancelDirect()).rejects.toThrow('connection reset');
    expect(stripe.checkout.sessions.list).not.toHaveBeenCalled();
  });
});

describe('upsertSubscription — a late event for the replaced incomplete subscription', () => {
  it('a deleted event for an ended subscription that is not the stored one keeps the row', async () => {
    dbMock.dbWrite.user.findFirst.mockResolvedValue({
      id: USER_ID,
      customerId: 'cus_1',
      subscriptions: [{ id: 'sub_new', updatedAt: new Date(), status: 'active' }],
    });

    await upsertSubscription(
      { id: SUB_ID, status: 'canceled', cancel_at: null } as never,
      'cus_1',
      new Date(),
      'customer.subscription.deleted'
    );

    expect(row.delete).not.toHaveBeenCalled();
  });
});

/**
 * "Update Payment Method" on a declined first payment sends the member back through subscribe with
 * the same price. They get a fresh Checkout, with the incomplete subscription ended first so it can
 * never be paid alongside the new one.
 */
const PRODUCT_ID = 'product_fixture_bronze';
const PRICE_ID = 'fixture_bronze_usd';

const subscription = (status: string) => ({
  id: SUB_ID,
  status,
  items: {
    data: [
      {
        id: 'subscription_item_fixture',
        price: {
          id: PRICE_ID,
          product: PRODUCT_ID,
          recurring: { interval: 'month', interval_count: 1 },
        },
      },
    ],
  },
});

const subscribe = () =>
  createSubscribeSession({
    priceId: PRICE_ID,
    customerId: 'customer_fixture',
    user: { id: 100, email: 'buyer@example.com' },
  });

describe('createSubscribeSession — an incomplete first-payment subscription', () => {
  beforeEach(() => {
    dbMock.dbRead.product.findMany.mockResolvedValue([
      { id: PRODUCT_ID, metadata: { tier: 'bronze' } },
    ]);
    stripe.customers.retrieve.mockResolvedValue({ id: 'customer_fixture', currency: 'usd' });
    stripe.prices.retrieve.mockResolvedValue({
      id: PRICE_ID,
      product: PRODUCT_ID,
      currency: 'usd',
      recurring: { interval: 'month', interval_count: 1 },
    });
    stripe.subscriptions.del.mockResolvedValue({ id: SUB_ID, status: 'canceled' });
    stripe.billingPortal.sessions.create.mockResolvedValue({ url: 'https://portal.example.test' });
    stripe.checkout.sessions.create.mockResolvedValue({
      id: 'checkout_session_fixture',
      url: 'https://checkout.example.test/session',
    });
  });

  it('ends the incomplete subscription and returns a fresh Checkout, not the portal', async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [subscription('incomplete')] });

    await expect(subscribe()).resolves.toEqual({
      sessionId: 'checkout_session_fixture',
      url: 'https://checkout.example.test/session',
    });

    expect(stripe.subscriptions.del).toHaveBeenCalledWith(SUB_ID, {}, undefined);
    expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items).toEqual([
      { price: PRICE_ID, quantity: 1 },
    ]);
  });

  it('opens no Checkout when the delete fails and the subscription was paid meanwhile', async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [subscription('incomplete')] });
    stripe.subscriptions.del.mockRejectedValue(openCheckoutRefusal());
    stripe.subscriptions.retrieve
      .mockResolvedValueOnce(incomplete)
      .mockResolvedValue({ ...incomplete, status: 'active' });

    await expect(subscribe()).rejects.toThrow('active checkout session');
    expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('still opens a fresh Checkout when Stripe keeps refusing the incomplete subscription', async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [subscription('incomplete')] });
    stripe.subscriptions.del.mockRejectedValue(
      Object.assign(
        new Error('You cannot cancel a subscription with an active checkout session.'),
        {
          rawType: 'invalid_request_error',
        }
      )
    );
    stripe.subscriptions.retrieve.mockResolvedValue({
      id: SUB_ID,
      status: 'incomplete',
      customer: 'customer_fixture',
      latest_invoice: 'in_first',
    });
    stripe.checkout.sessions.list.mockResolvedValue({ data: [] });

    await expect(subscribe()).resolves.toMatchObject({ sessionId: 'checkout_session_fixture' });
    expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith('in_first');
  });

  it('control: a past_due member on the same price still goes to the portal', async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [subscription('past_due')] });

    await expect(subscribe()).resolves.toMatchObject({ url: 'https://portal.example.test' });
    expect(stripe.subscriptions.del).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});
