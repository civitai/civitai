import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork, scriptedError } from '../../../test/scriptedTrpcNetwork';

// ReferralsProvider reads the query; outside Next there is no router to read it from.
vi.mock('next/router', () => {
  const router = { query: {}, push: vi.fn(), replace: vi.fn() };
  return { default: router, useRouter: () => router };
});

import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { ReferralsProvider } from '~/components/Referrals/ReferralsProvider';
import { DowngradeFeedbackModal } from '~/components/Stripe/MembershipChangePrevention';
import { PaddleProvider } from '~/providers/PaddleProvider';
import { PaymentProvider } from '~/shared/utils/prisma/enums';

const PRICE_ID = 'price_bronze_month';

/** Procedure paths the modal asked the server for. */
let asked: string[];
/** createSubscriptionSession inputs the modal sent. */
let sent: { priceId: string; confirmedAmountDue?: number }[];

function subscriptionOn(provider: PaymentProvider) {
  return {
    id: 'sub_fixture',
    status: 'active',
    cancelAtPeriodEnd: false,
    buzzType: 'yellow',
    metadata: {},
    product: { id: 'prod_gold', name: 'Gold', metadata: { tier: 'gold' }, provider, active: true },
    price: { id: 'price_gold', unitAmount: 5000, interval: 'month', currency: 'usd', active: true },
  };
}

function renderModal(provider: PaymentProvider, flags: { isGreen?: boolean } = {}) {
  const answer = (path: string, input: unknown) => {
    asked.push(path);
    if (path === 'stripe.createSubscriptionSession') {
      sent.push(input as { priceId: string; confirmedAmountDue?: number });
      return { sessionId: null, url: null };
    }
    if (path === 'subscriptions.getUserSubscription') return subscriptionOn(provider);
    if (path === 'vault.get') return { usedStorageKb: 0, storageKb: 1_000_000 };
    // What the server answers a Paddle member: there is no Stripe subscription to preview.
    if (path === 'stripe.previewSubscriptionChange')
      return provider === PaymentProvider.Stripe
        ? {
            kind: 'change',
            isUpgrade: false,
            currency: 'usd',
            chargedToday: 0,
            planAmount: 1000,
            discountAmount: 0,
            appliedBalance: 0,
            renewal: { amount: 1000, date: 2_000_000_000, interval: 'month' },
          }
        : scriptedError('BAD_REQUEST', 'You do not have a membership to change.');
    return undefined;
  };
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <ReferralsProvider>
        <PaddleProvider>
          <DialogProvider />
        </PaddleProvider>
      </ReferralsProvider>
    </ScriptedTrpcNetwork>,
    {
      user: { id: 1, email: 'member@example.test', tier: 'gold', refresh: async () => null },
      flags,
    }
  );
  dialogStore.trigger({
    component: DowngradeFeedbackModal,
    props: { priceId: PRICE_ID, fromTier: 'gold', toTier: 'bronze' },
  });
}

beforeEach(() => {
  asked = [];
  sent = [];
  // requireLogin (LoginPopover) swallows the click unless the page says it is signed in.
  window.isAuthed = true;
});
afterEach(() => dialogStore.closeAll());

describe('DowngradeFeedbackModal by payment provider', () => {
  test('a Paddle member gets the Downgrade button with no Stripe preview', async () => {
    renderModal(PaymentProvider.Paddle);

    await userEvent.click(page.getByRole('button', { name: 'Downgrade' }));

    // A preview fired at any point before the click would reach the network ahead of this.
    await vi.waitFor(() => expect(asked).toContain('paddle.updateSubscription'));
    expect(asked).not.toContain('stripe.previewSubscriptionChange');
  });

  test('a Stripe member is shown the preview and confirms the downgrade', async () => {
    renderModal(PaymentProvider.Stripe);

    await userEvent.click(page.getByRole('button', { name: 'Confirm downgrade' }));

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ priceId: PRICE_ID, confirmedAmountDue: 0 });
    expect(asked).toContain('stripe.previewSubscriptionChange');
  });

  test('a green Stripe downgrade is not asked to acknowledge a purchase', async () => {
    renderModal(PaymentProvider.Stripe, { isGreen: true });

    await userEvent.click(page.getByRole('button', { name: 'Confirm downgrade' }));

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(document.body.textContent).not.toContain('non-refundable');
  });
});
