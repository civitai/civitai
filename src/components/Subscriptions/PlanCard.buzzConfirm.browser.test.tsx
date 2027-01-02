import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork, scriptedError } from '../../../test/scriptedTrpcNetwork';

vi.mock('next/router', () => {
  const router = { query: {}, push: vi.fn(), replace: vi.fn() };
  return { default: router, useRouter: () => router };
});

import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { PlanCard } from '~/components/Subscriptions/PlanCard';
import { AppProvider } from '~/providers/AppProvider';
import type { UserContentSettings } from '~/server/schema/user.schema';
import type { SubscriptionPlan } from '~/server/services/subscriptions.service';

const PRICE_ID = 'price_gold_buzz_month';
const product = {
  id: 'prod_gold_buzz',
  name: 'Gold',
  provider: 'Civitai',
  defaultPriceId: PRICE_ID,
  metadata: { tier: 'gold', buzzPurchase: true, buzzPrice: 60000 },
  prices: [{ id: PRICE_ID, unitAmount: 5000, currency: 'usd', interval: 'month' }],
} as unknown as SubscriptionPlan;

/** Every purchaseWithBuzz input the card sent, in order. */
let sent: unknown[];
/** Whether the network has answered the balance query, which the button's click guard reads. */
let balanceAnswered: boolean;
/** The answers to the next purchases; `{ ok: true }` once used up. */
let purchaseAnswers: unknown[];

function answer(path: string, input: unknown) {
  if (path === 'buzz.getBuzzAccount') {
    balanceAnswered = true;
    return { yellow: 100_000, green: 100_000, blue: 0, red: 0 };
  }
  if (path === 'user.getUsageLimitTiers') return [];
  if (path === 'subscriptions.purchaseWithBuzz') {
    sent.push(input);
    return purchaseAnswers.shift() ?? { ok: true };
  }
  return undefined;
}

function renderCard() {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      {/* The Buzz button reads the server domains for its not-enough-Buzz route. */}
      <AppProvider
        settings={{} as UserContentSettings}
        seed={1}
        canIndex={false}
        liveNow={false}
        domain="blue"
        host={window.location.host}
        serverDomains={{
          green: { primary: 'civitai.green', aliases: [] },
          blue: { primary: window.location.host, aliases: [] },
          red: { primary: 'civitai.red', aliases: [] },
        }}
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed
      >
        <PlanCard product={product} subscription={null} />
        <DialogProvider />
      </AppProvider>
    </ScriptedTrpcNetwork>,
    { user: { id: 1 }, flags: { buzz: true } }
  );
}

async function clickBuy() {
  const button = page.getByRole('button', { name: /Get Gold with Buzz/ });
  // The button ignores clicks until the balance has loaded, and is disabled until then.
  await vi.waitFor(() => expect(balanceAnswered).toBe(true));
  await expect.element(button).toBeEnabled();
  await userEvent.click(button);
}

// docs/features/buzz-memberships.md → Rules: a Buzz membership is confirmed before the charge.
describe('PlanCard: Buzz membership purchase', () => {
  beforeEach(() => {
    sent = [];
    balanceAnswered = false;
    purchaseAnswers = [];
  });
  afterEach(() => {
    dialogStore.closeAll();
  });

  test('the click opens a confirm naming the plan, amount and Buzz type, and charges nothing', async () => {
    renderCard();
    await clickBuy();
    // Long enough for an ungated mutation to reach the network.
    await new Promise((r) => setTimeout(r, 200));
    expect(sent).toEqual([]);

    const dialog = page.getByRole('dialog');
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText('Gold membership, 1 month')).toBeVisible();
    await expect.element(dialog.getByText('60,000 Yellow Buzz')).toBeVisible();
  });

  test('confirm sends the purchase once, with its payment key', async () => {
    renderCard();
    await clickBuy();
    await userEvent.click(page.getByRole('button', { name: 'Pay with Buzz' }));

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      priceId: PRICE_ID,
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toHaveLength(1);
  });

  // Same key after a lost answer: a new one would charge a second time (PR #13174).
  test.each([
    [
      'keeps its key for a retry after a failure that may have charged',
      'INTERNAL_SERVER_ERROR',
      500,
      1,
    ],
    ['takes a new key after the server declined', 'BAD_REQUEST', 400, 2],
  ])('%s', async (_, code, httpStatus, keys) => {
    purchaseAnswers = [scriptedError(code, code, httpStatus)];
    renderCard();
    for (const sends of [1, 2]) {
      await clickBuy();
      await userEvent.click(page.getByRole('button', { name: 'Pay with Buzz' }));
      await vi.waitFor(() => expect(sent).toHaveLength(sends));
      await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    }

    expect(
      new Set(sent.map((input) => (input as { idempotencyKey: string }).idempotencyKey)).size
    ).toBe(keys);
  });

  test('cancel sends nothing', async () => {
    renderCard();
    await clickBuy();
    await userEvent.click(page.getByRole('button', { name: 'Cancel' }));

    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toEqual([]);
  });
});
