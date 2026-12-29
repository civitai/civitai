import { page } from 'vitest/browser';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/component-setup';
import { BaseUsdcOptions } from './BaseUsdcOptions';

describe('Base USDC deposit options', () => {
  it('keeps preparation separate and opens only the four public markets', async () => {
    const { rerender } = await renderWithProviders(
      <BaseUsdcOptions ticker="usdc" network={{ code: 'USDCBASE', network: 'Base' }} />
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

    await rerender(<BaseUsdcOptions ticker="usdc" network={{ code: 'usdcsol', network: 'sol' }} />);
    expect(document.querySelector('a[href*="bitpont.com"]')).toBeNull();
  });

  it.each([
    ['usdc', null],
    ['usdt', { code: 'usdtbase', network: 'base' }],
    ['usdc', { code: 'usdcbase', network: 'eth' }],
    ['usdc', { code: 'usdcerc20', network: 'base' }],
  ] as const)(
    'hides Base options for an unresolved or different selection (%s, %j)',
    async (ticker, network) => {
      await renderWithProviders(<BaseUsdcOptions ticker={ticker} network={network} />);
      expect(document.querySelector('a[href*="bitpont.com"]')).toBeNull();
    }
  );
});
