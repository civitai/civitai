import Router from 'next/router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BUZZ_BALANCE_STORAGE_KEY } from '~/components/Buzz/buzz-balance-reuse';
import { ReferralsProvider } from '~/components/Referrals/ReferralsProvider';
import { StripeManageSubscriptionButton } from '~/components/Stripe/ManageSubscriptionButton';
import { SubscribeButton } from '~/components/Stripe/SubscribeButton';
import { PaymentProvider } from '~/shared/utils/prisma/enums';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';

// The Buzz balance stored for `buzzBalanceReuse` is cleared before the browser leaves for a payment
// page whose URL the server returned. A credit from that page can land while no tab listens to
// signals; a stored copy left behind would be shown for up to 2 minutes after the return.
// The fakes are the network (the tRPC wire) and `next/router` (the component setup's mock, whose
// `push` stands in for leaving the site); localStorage is the browser's own.

const viewer = { id: 990000201, username: 'payer', email: 'payer@example.com' };
const CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_abc';
const INVOICE_URL = 'https://invoice.stripe.com/i/acct_test/inv_test';
const PORTAL_URL = 'https://billing.stripe.com/p/session/test_portal';

let wire: ReturnType<typeof installTrpcWire> | undefined;
/** For each `Router.push`, the URL and whether the stored balance was still there at that moment. */
let pushes: Array<{ url: string; storedAtPush: boolean }> = [];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    BUZZ_BALANCE_STORAGE_KEY,
    JSON.stringify({ userId: viewer.id, at: Date.now() - 10_000, balance: { yellow: 50 } })
  );
  pushes = [];
  // requireLogin (LoginPopover) swallows the click unless the page says it is signed in.
  window.isAuthed = true;
  vi.mocked(Router.push).mockImplementation(async (url) => {
    pushes.push({
      url: String(url),
      storedAtPush: localStorage.getItem(BUZZ_BALANCE_STORAGE_KEY) !== null,
    });
    return true;
  });
});
afterEach(() => {
  wire?.restore();
  vi.mocked(Router.push).mockReset().mockResolvedValue(true);
  localStorage.clear();
});

function mount(ui: React.ReactElement, responses: Parameters<typeof installTrpcWire>[0]) {
  wire = installTrpcWire({
    'subscriptions.getUserSubscription': () => null,
    ...responses,
  });
  renderWithTrpcWire(<ReferralsProvider>{ui}</ReferralsProvider>, {
    viewer,
    flags: { buzz: true, buzzBalanceReuse: true },
  });
}

describe('payment redirects clear the stored Buzz balance', () => {
  test.each([
    ['a hosted Stripe Checkout session', CHECKOUT_URL, 'cs_test_abc'],
    ['a hosted invoice for a plan change waiting on payment', INVOICE_URL, null],
  ])('subscribe returning %s: cleared before Router.push(url)', async (_, url, sessionId) => {
    mount(
      <SubscribeButton priceId="price_test" forceProvider={PaymentProvider.Stripe}>
        <button type="button">Subscribe</button>
      </SubscribeButton>,
      { 'stripe.createSubscriptionSession': () => ({ sessionId, url }) }
    );
    await page.getByRole('button', { name: 'Subscribe' }).click();
    await expect.poll(() => pushes).toEqual([{ url, storedAtPush: false }]);
    expect(localStorage.getItem(BUZZ_BALANCE_STORAGE_KEY)).toBeNull();
  });

  test('manage subscription: cleared before Router.push(portal url)', async () => {
    mount(
      <StripeManageSubscriptionButton>
        <button type="button">Manage</button>
      </StripeManageSubscriptionButton>,
      { 'stripe.createManageSubscriptionSession': () => ({ url: PORTAL_URL }) }
    );
    await page.getByRole('button', { name: 'Manage' }).click();
    await expect.poll(() => pushes).toEqual([{ url: PORTAL_URL, storedAtPush: false }]);
  });
});
