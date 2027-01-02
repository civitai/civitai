import { page } from '@vitest/browser/context';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/component-setup';

import { DepositAmounts } from '~/components/Buzz/CryptoDeposit/DepositHistory';

const credited = { status: 'finished', buzzCredited: 12344, outcomeAmount: 12.344 };

const renderAmounts = async (
  deposit: Partial<typeof credited> | object,
  feeUsdc: number | null
) => {
  renderWithProviders(
    <>
      <DepositAmounts deposit={{ ...credited, ...deposit }} feeUsdc={feeUsdc} />
      <span>rendered</span>
    </>
  );
  await expect.element(page.getByText('rendered')).toBeVisible();
};

describe('DepositAmounts', () => {
  it('shows what a credited deposit came to when there are no fee figures', async () => {
    await renderAmounts({}, null);
    await expect.element(page.getByText('Received: $12.34', { exact: true })).toBeVisible();
  });

  it('shows it beside the fee when there is one', async () => {
    await renderAmounts({}, 0.2 + 0.1);
    await expect
      .element(page.getByText('Received: $12.34 · Fee: $0.30', { exact: true }))
      .toBeVisible();
  });

  it.each([
    ['a failed deposit, whose stored amount is not what arrived', { status: 'failed' }],
    ['a held deposit', { status: 'held' }],
    ['a deposit Support paid by hand', { status: 'hand_paid' }],
    ['a deposit that has no Buzz yet', { buzzCredited: null }],
    ['a credited deposit with no stored amount', { outcomeAmount: 0 }],
  ])('leaves it out for %s', async (_name, deposit) => {
    await renderAmounts(deposit, null);
    expect(document.body.textContent).not.toMatch(/Received/);
  });
});
