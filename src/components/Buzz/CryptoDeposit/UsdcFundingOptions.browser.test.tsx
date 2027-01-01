import { page } from 'vitest/browser';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/component-setup';
import { UsdcFundingOptions } from './UsdcFundingOptions';

const base = [{ ticker: 'usdc', networks: [{ network: 'base' }] }];
const sol = [{ ticker: 'usdc', networks: [{ network: 'sol' }] }];
const solana = {
  ticker: 'usdc',
  network: { code: 'USDCSOL', network: 'Sol' },
  chain: 'sol',
  currencies: sol,
};

describe('USDC deposit options', () => {
  it('keeps preparation separate and opens only the four public markets', async () => {
    const { rerender } = await renderWithProviders(
      <UsdcFundingOptions
        chain="evm"
        currencies={base}
        ticker="usdc"
        network={{ code: 'USDCBASE', network: 'Base' }}
      />
    );
    const link = page.getByText('Swap ETH for USDC on Base');
    await expect.element(link).not.toBeVisible();
    await page.getByText('Need USDC on Base?').click();
    await expect.element(link).toBeVisible();
    await expect.element(page.getByText(/Never use your Buzz deposit address/)).toBeVisible();
    await expect.element(page.getByText(/Bitpont may earn a fee/)).toBeVisible();
    await expect
      .element(page.getByText('Bridge Binance-Peg USDC from BNB Smart Chain to Base'))
      .toBeVisible();
    const routes = [...document.querySelectorAll<HTMLAnchorElement>('details a')];
    expect(routes.map((a) => a.href)).toEqual([
      'https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace',
      'https://www.bitpont.com/bridge/ethereum/usdc/base/usdc/#bridgeTicket',
      'https://www.bitpont.com/bridge/solana/usdc/base/usdc/#bridgeTicket',
      'https://www.bitpont.com/bridge/evm-56/usdc/base/usdc/#bridgeTicket',
    ]);
    for (const route of routes) {
      expect(route.target).toBe('_blank');
      expect(route.relList.contains('noreferrer')).toBe(true);
      expect(route.relList.contains('noopener')).toBe(true);
    }

    await rerender(
      <UsdcFundingOptions
        chain="evm"
        currencies={base}
        ticker="usdc"
        network={{ code: 'usdcsol', network: 'sol' }}
      />
    );
    expect(document.querySelector('a[href*="bitpont.com"]')).toBeNull();
  });

  it('only offers Solana funding for the matching address family and currency', async () => {
    const { rerender } = await renderWithProviders(<UsdcFundingOptions {...solana} />);
    await page.getByText('Need USDC on Solana?').click();
    await expect.element(page.getByText(/Keep some SOL/)).toBeVisible();
    const routes = [...document.querySelectorAll<HTMLAnchorElement>('details a')];
    expect(routes.map((a) => a.href)).toEqual([
      'https://www.bitpont.com/swap/sol/usdc/#swap-workspace',
      'https://www.bitpont.com/bridge/evm-56/usdt/solana/usdc/#bridgeTicket',
      'https://www.bitpont.com/bridge/evm-56/usdc/solana/usdc/#bridgeTicket',
    ]);
    for (const route of routes) {
      expect(route.target).toBe('_blank');
      expect(route.referrerPolicy).toBe('no-referrer');
      expect(route.rel).toBe('noopener noreferrer');
    }
    await rerender(
      <UsdcFundingOptions
        chain="evm"
        ticker="USDC"
        network={{ code: 'usdcbase', network: 'base' }}
        currencies={base}
      />
    );
    expect(document.querySelector('details')?.open).toBe(false);
    expect(document.querySelector('a[href*="/solana/usdc/#"]')).toBeNull();
  });

  it('omits direct deposits individually and hides the panel if all sources are payable', async () => {
    const payable = [
      ...sol,
      { ticker: 'SOL', networks: [{ network: 'SOL' }] },
      { ticker: 'usdc', networks: [{ network: 'bsc' }] },
    ];
    const { rerender } = await renderWithProviders(
      <UsdcFundingOptions {...solana} currencies={payable} />
    );
    expect(document.querySelectorAll('details a')).toHaveLength(1);
    expect(document.querySelector('details a')?.getAttribute('href')).toContain('/evm-56/usdt/');
    await rerender(
      <UsdcFundingOptions
        {...solana}
        currencies={[...payable, { ticker: 'usdt', networks: [{ network: 'bsc' }] }]}
      />
    );
    expect(document.querySelector('details')).toBeNull();
    await rerender(
      <UsdcFundingOptions
        chain="evm"
        ticker="usdc"
        network={{ code: 'usdcbase', network: 'base' }}
        currencies={[...base, ...sol]}
      />
    );
    expect(document.querySelectorAll('details a')).toHaveLength(3);
    expect(document.querySelector('a[href*="/bridge/solana/"]')).toBeNull();
  });

  it.each([
    { chain: 'evm' },
    { ticker: 'sol' },
    { network: { code: 'usdcbase', network: 'sol' } },
    { currencies: undefined },
    { currencies: [] },
  ])(
    'does not show Solana routes during an unresolved or mismatched selection %j',
    async (overrides) => {
      await renderWithProviders(<UsdcFundingOptions {...solana} {...overrides} />);
      expect(document.querySelector('details')).toBeNull();
    }
  );

  it.each([
    ['usdc', null],
    ['usdt', { code: 'usdtbase', network: 'base' }],
    ['usdc', { code: 'usdcbase', network: 'eth' }],
    ['usdc', { code: 'usdcerc20', network: 'base' }],
  ] as const)(
    'hides Base options for an unresolved or different selection (%s, %j)',
    async (ticker, network) => {
      await renderWithProviders(
        <UsdcFundingOptions chain="evm" currencies={base} ticker={ticker} network={network} />
      );
      expect(document.querySelector('a[href*="bitpont.com"]')).toBeNull();
    }
  );
});
