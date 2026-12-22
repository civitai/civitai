import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

vi.mock('next/router', () => {
  const router = { query: {}, push: vi.fn(), replace: vi.fn() };
  return { default: router, useRouter: () => router };
});

import { BuzzPurchaseLayout } from '~/components/Buzz/BuzzPurchaseLayout';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import BuyBuzzModal from '~/components/Modals/BuyBuzzModal';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';

const BRONZE = {
  id: 'prod_bronze',
  name: 'Bronze',
  defaultPriceId: 'price_bronze',
  price: { id: 'price_bronze', unitAmount: 1000, currency: 'usd', interval: 'month' },
  prices: [],
  metadata: { tier: 'bronze', monthlyBuzz: 10000, buzzType: 'green', rewardsMultiplier: 2 },
};

function answer(path: string) {
  if (path === 'subscriptions.getPlans') return [BRONZE];
  if (path === 'user.getSettings') return { dismissedAlerts: [] };
  return undefined;
}

// civitai.red: `isGreen` off, so a non-green purchase is the crypto flow with NoCryptoUpsell beside it.
function renderOnRed(children: ReactNode) {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <AppProvider
        seed={1}
        canIndex={false}
        domain="red"
        host="civitai.red"
        serverDomains={
          {
            blue: { primary: 'civitai.com', aliases: [] },
            red: { primary: 'civitai.red', aliases: [] },
            green: { primary: 'civitai.green', aliases: [] },
          } as never
        }
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed={false}
        settings={undefined as never}
        liveNow={false}
      >
        <SignalProvider>{children}</SignalProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>,
    { user: { id: 1 }, flags: { isGreen: false, membershipsV2: true } }
  );
}

const renderLayout = (initialBuzzType?: BuzzSpendType) =>
  renderOnRed(
    <BuzzPurchaseLayout initialBuzzType={initialBuzzType} onPurchaseSuccess={() => undefined} />
  );

function openModal(initialBuzzType?: BuzzSpendType) {
  renderOnRed(<DialogProvider />);
  dialogStore.trigger({ component: BuyBuzzModal, props: { initialBuzzType } });
}

// hq:civitai_red_unlock_z306: a card membership grants Green Buzz, which can't unlock the
// mature result a Yellow purchase on .red is for.
describe('BuzzPurchaseLayout on civitai.red', () => {
  test('a Yellow purchase offers no membership checkout, and says why', async () => {
    renderLayout('yellow');

    await expect.element(page.getByText(/neither one unlocks mature results/)).toBeVisible();
    await expect.element(page.getByRole('link', { name: /Buy Green Buzz/ })).toBeVisible();
    expect(page.getByRole('link', { name: /Get Bronze/ }).elements()).toHaveLength(0);
  });

  test('a purchase with no Buzz type still pitches the membership', async () => {
    renderLayout(undefined);

    await expect.element(page.getByRole('link', { name: /Get Bronze/ })).toBeVisible();
  });
});

describe('BuyBuzzModal on civitai.red', () => {
  afterEach(() => dialogStore.closeAll());

  test('a Yellow purchase shows no rewards banner', async () => {
    openModal('yellow');

    await expect.element(page.getByText(/neither one unlocks mature results/)).toBeVisible();
    expect(page.getByText(/You can earn Blue Buzz for free/).elements()).toHaveLength(0);
    expect(page.getByRole('link', { name: /Members earn up to/ }).elements()).toHaveLength(0);
  });

  test('a purchase with no Buzz type keeps it', async () => {
    openModal(undefined);

    await expect.element(page.getByText(/You can earn Blue Buzz for free/)).toBeVisible();
  });
});
