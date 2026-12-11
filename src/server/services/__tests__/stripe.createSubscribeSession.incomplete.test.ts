import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * A declined first payment leaves the subscription `incomplete`. "Update Payment Method" sends
 * the member back through subscribe with the same price, which treated the incomplete
 * subscription as their live plan and opened the billing portal on an invoice they could not pay.
 * They must get a fresh Checkout instead, with the incomplete subscription ended first so it can
 * never be paid alongside the new one.
 */

const { stripe } = vi.hoisted(() => ({
  stripe: {
    subscriptions: { list: vi.fn(), del: vi.fn(), retrieve: vi.fn(), update: vi.fn() },
    customers: { retrieve: vi.fn() },
    prices: { retrieve: vi.fn(), list: vi.fn() },
    billingPortal: { sessions: { create: vi.fn() } },
    checkout: { sessions: { create: vi.fn(), list: vi.fn(), expire: vi.fn() } },
  },
}));

vi.mock('~/server/utils/get-server-stripe', () => ({ getServerStripe: async () => stripe }));

import { createSubscribeSession } from '~/server/services/stripe.service';

const PRODUCT_ID = 'product_fixture_bronze';
const PRICE_ID = 'fixture_bronze_usd';
const SUB_ID = 'subscription_fixture_incomplete';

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

beforeEach(() => {
  vi.resetAllMocks();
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

describe('createSubscribeSession — an incomplete first-payment subscription', () => {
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

  it('opens no Checkout when ending the incomplete subscription fails', async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [subscription('incomplete')] });
    stripe.subscriptions.del.mockRejectedValue(new Error('connection reset'));

    await expect(subscribe()).rejects.toThrow('connection reset');
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('control: a past_due member on the same price still goes to the portal', async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [subscription('past_due')] });

    await expect(subscribe()).resolves.toMatchObject({ url: 'https://portal.example.test' });
    expect(stripe.subscriptions.del).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});
