import { page } from '@vitest/browser/context';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/component-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

import type * as TrpcMod from '~/utils/trpc';
import {
  CurrencyBadges,
  useCurrencySelection,
} from '~/components/Buzz/CryptoDeposit/CurrencySelector';

// A coin NowPayments has switched off must leave the selector, including when it is the default
// pick, so nobody is handed an address for a payment NowPayments will not take.

const net = (code: string, network: string, chain: string, availableForPayment?: boolean) => ({
  code,
  name: code,
  network,
  ticker: null,
  logoUrl: null,
  isStable: true,
  minAmount: null,
  minAmountUsd: null,
  chain,
  availableForPayment,
});

let currencies: unknown[] = [];

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  trpc: makeTrpcProxy({
    'nowPayments.getSupportedCurrencies': {
      useQuery: () => ({ data: currencies, isLoading: false }),
    },
    'nowPayments.getMinAmount': {
      useQuery: () => ({ data: undefined, isFetching: false }),
    },
  }),
}));

const onSelect = vi.fn();

function Harness() {
  const state = useCurrencySelection({ selectedFiat: 'usd', onFiatChange: vi.fn(), onSelect });
  return (
    <>
      <CurrencyBadges state={state} />
      <span data-testid="selected">
        {state.selectedTicker}:{state.selectedCode}
      </span>
    </>
  );
}

function render(groups: unknown[]) {
  currencies = groups;
  onSelect.mockClear();
  renderWithProviders(<Harness />, { user: { id: 7, isModerator: false } });
}

describe('CurrencyBadges with coins NowPayments has off', () => {
  it('moves the default pick off a hidden network to a payable one', async () => {
    render([
      {
        ticker: 'usdc',
        name: 'USDC',
        networks: [net('usdcop', 'op', 'evm', false), net('usdcbase', 'base', 'evm', true)],
      },
    ]);

    await expect.element(page.getByTestId('selected')).toHaveTextContent('usdc:usdcbase');
    // Single payable network left, so the badge shows no network count.
    expect(document.body.textContent).not.toMatch(/·2/);
  });

  it('moves off a ticker whose every network is hidden', async () => {
    render([
      { ticker: 'usdc', name: 'USDC', networks: [net('usdcop', 'op', 'evm', false)] },
      { ticker: 'btc', name: 'Bitcoin', networks: [net('btc', 'btc', 'btc')] },
    ]);

    await expect.element(page.getByTestId('selected')).toHaveTextContent('btc:btc');
    expect(onSelect).toHaveBeenLastCalledWith('btc', 'btc');
    expect(page.getByText('USDC').elements()).toHaveLength(0);
  });
});
