import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';

const { OnrampGuidance } = await import('~/components/Buzz/CryptoDeposit/OnrampGuidance');

// A buyer followed this guide, sent on a network the deposit address does not take and was never
// credited. Every service row has to say which network to use.

let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({ 'user.getSettings': () => ({ dismissedAlerts: [] }) });
});
afterEach(() => wire.restore());
const render = () =>
  renderWithTrpcWire(<OnrampGuidance />, { viewer: { id: 1, username: 'buyer' }, flags: {} });

const REMINDER =
  'Send on the network shown with your deposit address. Other networks aren’t credited.';

describe('OnrampGuidance network reminder', () => {
  test('the header says other networks are not credited', async () => {
    render();

    await expect
      .element(page.getByText(/crypto sent on any other network isn.t credited/))
      .toBeVisible();
  });

  test('every service on every tab says which network to send on', async () => {
    render();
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
