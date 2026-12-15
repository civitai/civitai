import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Button } from '@mantine/core';
import { Notifications, notifications } from '@mantine/notifications';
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
import { SubscribeButton } from '~/components/Stripe/SubscribeButton';
import { PaymentProvider } from '~/shared/utils/prisma/enums';
import {
  PLAN_CHANGE_IN_PROGRESS_MESSAGE,
  PLAN_CHANGE_REFRESH_MESSAGE,
} from '~/shared/constants/plan-change.constants';

type SubscribeInput = { priceId: string; confirmedAmountDue?: number; confirmedCurrency?: string };

const PRICE_ID = 'price_gold_month';
const PREVIEW = {
  kind: 'change',
  isUpgrade: true,
  currency: 'usd',
  chargedToday: 5000,
  planAmount: 5000,
  discountAmount: 0,
  appliedBalance: 0,
  renewal: { amount: 5000, date: 2_000_000_000, interval: 'month' },
};
const ERROR_TITLE = 'Sorry, there was an error while trying to subscribe. Please try again later';

/** Every createSubscriptionSession input the button sent, in order. */
let sent: SubscribeInput[];
/** How the server answers createSubscriptionSession: a tRPC error code, or null to succeed. */
let refuse: (input: SubscribeInput) => string | null;
/** The message the refusal carries. */
let refusalMessage: string;

function answer(path: string, input: unknown) {
  if (path === 'stripe.previewSubscriptionChange') return PREVIEW;
  if (path === 'stripe.createSubscriptionSession') {
    sent.push(input as SubscribeInput);
    const code = refuse(input as SubscribeInput);
    return code ? scriptedError(code, refusalMessage) : { sessionId: null, url: null };
  }
  return undefined;
}

function renderButton(
  onSuccess?: () => void,
  opts: { green?: boolean; isDowngrade?: boolean } = {}
) {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <ReferralsProvider>
        <SubscribeButton
          priceId={PRICE_ID}
          forceProvider={PaymentProvider.Stripe}
          onSuccess={onSuccess}
          isDowngrade={opts.isDowngrade}
        >
          <Button>Get Gold</Button>
        </SubscribeButton>
        <DialogProvider />
        <Notifications />
      </ReferralsProvider>
    </ScriptedTrpcNetwork>,
    // onSuccess awaits refresh(); without it the success path throws before onSuccess runs.
    {
      user: { id: 1, email: 'member@example.test', refresh: async () => null },
      flags: { isGreen: opts.green },
    }
  );
}

beforeEach(() => {
  sent = [];
  refusalMessage = PLAN_CHANGE_REFRESH_MESSAGE;
  refuse = (input) => (input.confirmedAmountDue === undefined ? 'CONFLICT' : null);
  // requireLogin (LoginPopover) swallows the click unless the page says it is signed in.
  window.isAuthed = true;
});
afterEach(() => {
  dialogStore.closeAll();
  // The toast store outlives each render; earlier tests' toasts hold later ones in its queue.
  notifications.clean();
});

describe('SubscribeButton — a plan change sent without the amount', () => {
  test('shows the amount on refusal and resends with it once the member confirms', async () => {
    const succeeded = vi.fn();
    renderButton(succeeded);
    await userEvent.click(page.getByRole('button', { name: 'Get Gold' }));

    await userEvent.click(page.getByRole('button', { name: 'Pay $50 and change plan' }));

    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0].confirmedAmountDue).toBeUndefined();
    expect(sent[1]).toMatchObject({
      priceId: PRICE_ID,
      confirmedAmountDue: 5000,
      confirmedCurrency: 'usd',
    });
    await vi.waitFor(() => expect(succeeded).toHaveBeenCalled());
  });

  test('RED CONTROL: any other refusal is an error toast, with no confirm step', async () => {
    refuse = () => 'BAD_REQUEST';
    renderButton();
    await userEvent.click(page.getByRole('button', { name: 'Get Gold' }));

    await expect.element(page.getByText(ERROR_TITLE)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('Confirm your plan change');
    expect(sent).toHaveLength(1);
  });

  test('the plan-change lock CONFLICT shows its message, with no confirm step', async () => {
    refuse = () => 'CONFLICT';
    refusalMessage = PLAN_CHANGE_IN_PROGRESS_MESSAGE;
    renderButton();
    await userEvent.click(page.getByRole('button', { name: 'Get Gold' }));

    await expect.element(page.getByText(PLAN_CHANGE_IN_PROGRESS_MESSAGE)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('Confirm your plan change');
    expect(sent).toHaveLength(1);
  });

  test('any other CONFLICT (outcome unknown) shows its message, with no confirm step', async () => {
    const outcomeUnknown =
      'We could not confirm whether your plan change went through. Please check your membership page in a few minutes before trying again.';
    refuse = () => 'CONFLICT';
    refusalMessage = outcomeUnknown;
    renderButton();
    await userEvent.click(page.getByRole('button', { name: 'Get Gold' }));

    await expect.element(page.getByText(outcomeUnknown)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('Confirm your plan change');
    expect(sent).toHaveLength(1);
  });

  test('a refused resend that already carried the amount does not reopen the confirm step', async () => {
    refuse = () => 'CONFLICT';
    renderButton();
    await userEvent.click(page.getByRole('button', { name: 'Get Gold' }));
    await userEvent.click(page.getByRole('button', { name: 'Pay $50 and change plan' }));

    await expect.element(page.getByText(ERROR_TITLE)).toBeInTheDocument();
    expect(sent).toHaveLength(2);
    // Closed after the confirm and never reopened; a reopen would hold it here.
    await expect.element(page.getByText('Confirm your plan change')).not.toBeInTheDocument();
  });
});

describe('SubscribeButton — green purchase acknowledgement', () => {
  test('a green purchase asks for the acknowledgement before sending anything', async () => {
    renderButton(undefined, { green: true });
    await userEvent.click(page.getByRole('button', { name: 'Get Gold' }));

    await expect.element(page.getByText('This purchase is')).toBeInTheDocument();
    expect(sent).toHaveLength(0);
  });

  test('a green downgrade skips it and sends the change', async () => {
    renderButton(undefined, { green: true, isDowngrade: true });
    await userEvent.click(page.getByRole('button', { name: 'Get Gold' }));

    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
    expect(document.body.textContent).not.toContain('non-refundable');
  });
});
