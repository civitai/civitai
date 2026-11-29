import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type * as TrpcUtils from '~/utils/trpc';

// A customer bought USDC through a service in this guide and sent it on a network the deposit
// address does not take; nothing was credited. Every service row has to say which network to use.

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof TrpcUtils>()),
    trpc: makeTrpcProxy({
      'user.getSettings': {
        useQuery: () => ({ data: { dismissedAlerts: [] }, isLoading: false, isError: false }),
      },
    }),
  };
});

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 1 }) }));

vi.mock('~/providers/FeatureFlagsProvider', () => ({
  useFeatureFlags: () => ({}),
  useOptionalFeatureFlags: () => ({}),
  useFeatureFlagsReady: () => true,
}));

import { renderWithProviders } from '../../../../test/component-setup';
import { OnrampGuidance } from '~/components/Buzz/CryptoDeposit/OnrampGuidance';

const REMINDER =
  'Send on the network shown with your deposit address. Other networks aren’t credited.';

describe('OnrampGuidance network reminder', () => {
  test('the header says other networks are not credited', async () => {
    renderWithProviders(<OnrampGuidance />);

    await expect
      .element(page.getByText(/crypto sent on any other network isn.t credited/))
      .toBeVisible();
  });

  test.each([
    ['Europe', ['Revolut', 'MoonPay', 'Kraken', 'Coinbase', 'Peer']],
    ['US', ['PayPal', 'Cash App', 'Venmo', 'Coinbase', 'Peer']],
  ])('every service on the %s tab says which network to send on', async (tab, services) => {
    renderWithProviders(<OnrampGuidance />);
    await userEvent.click(page.getByRole('tab', { name: tab }));

    const panel = page.getByRole('tabpanel', { name: tab });
    for (const name of services)
      await expect.element(panel.getByText(name, { exact: true })).toBeVisible();
    await vi.waitFor(() => {
      expect(panel.getByText(REMINDER).elements()).toHaveLength(services.length);
    });
  });
});
