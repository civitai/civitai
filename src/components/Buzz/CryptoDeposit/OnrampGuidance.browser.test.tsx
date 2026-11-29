import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type * as TrpcUtils from '~/utils/trpc';

// A buyer followed this guide, sent on a network the deposit address does not take and was never
// credited. Every service row has to say which network to use.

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

  test('every service on every tab says which network to send on', async () => {
    renderWithProviders(<OnrampGuidance />);
    await expect.element(page.getByRole('tab').first()).toBeVisible();
    const tabs = page.getByRole('tab').elements();
    expect(tabs.length).toBeGreaterThan(1);

    for (const tab of tabs) {
      const name = tab.textContent ?? '';
      await userEvent.click(tab);
      const panel = page.getByRole('tabpanel', { name });
      // Each service row has one Visit link.
      await expect.element(panel.getByRole('link', { name: 'Visit' }).first()).toBeVisible();
      const services = panel.getByRole('link', { name: 'Visit' }).elements().length;
      expect(services, name).toBeGreaterThan(0);
      expect(panel.getByText(REMINDER).elements(), name).toHaveLength(services);
    }
  });
});
