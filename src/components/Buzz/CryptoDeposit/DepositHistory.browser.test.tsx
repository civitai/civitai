import { page } from '@vitest/browser/context';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';

import type * as SignalsMod from '~/components/Signals/SignalsProvider';
import { DepositHistory } from '~/components/Buzz/CryptoDeposit/DepositHistory';

// The signal hub is a live connection to another service.
vi.mock('~/components/Signals/SignalsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof SignalsMod>()),
  useSignalContext: () => ({ status: 'connected' }),
}));

let wire: ReturnType<typeof installTrpcWire>;
afterEach(() => wire.restore());

const xmr = {
  paymentId: 1,
  date: new Date().toISOString(),
  amountSent: 0.05,
  currencySent: 'xmr',
  outcomeAmount: 12.344,
  buzzCredited: 12344,
  bonusBuzz: null,
  multiplier: null,
  status: 'finished',
  depositFee: null,
  serviceFee: null,
  feeCurrency: null,
  paidFiat: null,
  chain: 'xmr',
};

const renderHistory = async (deposit: Partial<typeof xmr> | Record<string, unknown>) => {
  wire = installTrpcWire({
    'nowPayments.getDepositHistory': () => ({ deposits: [{ ...xmr, ...deposit }], total: 1 }),
    'nowPayments.getSupportedCurrencies': () => [],
  });
  renderWithTrpcWire(<DepositHistory />, { viewer: { id: 1, username: 'buyer' }, flags: {} });
  await expect.element(page.getByText('0.05', { exact: true })).toBeVisible();
};

describe('DepositHistory amount received', () => {
  it('shows what a credited deposit came to when there are no fee figures', async () => {
    await renderHistory({});
    await expect.element(page.getByText('Received: $12.34', { exact: true })).toBeVisible();
  });

  it('shows it beside the fee when there is one', async () => {
    await renderHistory({ depositFee: 0.2, serviceFee: 0.1 });
    await expect
      .element(page.getByText('Received: $12.34 · Fee: $0.30', { exact: true }))
      .toBeVisible();
  });

  it.each([
    [
      'a failed deposit, whose stored amount is not what arrived',
      { status: 'failed', buzzCredited: null },
    ],
    ['a held deposit', { status: 'held', buzzCredited: null }],
    ['a deposit Support paid by hand', { status: 'hand_paid' }],
    ['a credited deposit with no stored amount', { outcomeAmount: 0 }],
  ])('leaves it out for %s', async (_name, deposit) => {
    await renderHistory(deposit);
    expect(document.body.textContent).not.toMatch(/Received/);
  });
});
