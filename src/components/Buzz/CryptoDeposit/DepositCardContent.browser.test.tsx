import { page } from '@vitest/browser/context';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/component-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

import type * as TrpcMod from '~/utils/trpc';
import { DepositCardContent } from '~/components/Buzz/CryptoDeposit/DepositCardContent';

// A depositor on the Solana chain can pick SOL or USDC (chain-config targets usdcsol). The
// "send X on the Solana network only" warning is the last thing they read before sending, so it
// must name the token they actually picked.

let selectedTicker = 'usdc';
let selectedNetwork: { network: string } | null = null;
let selectedCode = '';

vi.mock('~/components/Buzz/CryptoDeposit/CurrencySelector', () => ({
  useCurrencySelection: () => ({
    selectedTicker,
    selectedCode,
    selectedGroup: null,
    selectedNetwork,
  }),
  CurrencyBadges: () => null,
  MinDepositInfo: () => null,
  MinDepositWarning: () => null,
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  trpc: makeTrpcProxy({
    'nowPayments.getBuzzConversionRate': {
      useQuery: () => ({ data: undefined, isFetching: false }),
    },
  }),
}));
vi.mock('~/components/UserSettings/hooks', () => ({
  useCurrentUserSettings: () => ({}),
  useMutateUserSettings: () => ({ mutate: vi.fn() }),
}));
vi.mock('~/components/Buzz/CryptoDeposit/BulkBonusNotice', () => ({ BulkBonusNotice: () => null }));
vi.mock('~/components/Buzz/CryptoDeposit/FiatMenu', () => ({ FiatMenu: () => null }));
vi.mock('qrcode.react', () => ({ QRCodeSVG: () => null }));

function renderCard(chain: string, ticker: string, network: string | null = null, code = '') {
  selectedTicker = ticker;
  selectedCode = code;
  selectedNetwork = network ? { network } : null;
  renderWithProviders(
    <DepositCardContent
      depositAddress="So11111111111111111111111111111111111111112"
      error={null}
      loading={false}
      onRetry={vi.fn()}
      chain={chain}
      onCurrencySelect={vi.fn()}
    />,
    { user: { id: 7, isModerator: false } }
  );
}

describe('DepositCardContent Solana network warning', () => {
  it('tells a USDC depositor to send USDC, never SOL', async () => {
    renderCard('sol', 'usdc');
    await expect.element(page.getByText(/Solana network/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Send SOL/);
    expect(document.body.textContent).toMatch(/Send USDC on the/);
    expect(document.body.textContent).toMatch(/USDC\s+sent via Base is not supported/);
  });

  it('tells a SOL depositor to send SOL', async () => {
    renderCard('sol', 'sol');
    await expect.element(page.getByText(/Solana network/)).toBeInTheDocument();
    expect(document.body.textContent).toMatch(/Send SOL on the/);
    expect(document.body.textContent).toMatch(/SOL\s+sent via Base is not supported/);
  });

  it('leaves the other chains alone', async () => {
    renderCard('btc', 'btc');
    await expect.element(page.getByTestId('cbbtc-warning')).toBeInTheDocument();
    expect(document.body.textContent).toMatch(/Send BTC on the/);
    expect(document.body.textContent).not.toMatch(/Solana/);
  });
});

describe('DepositCardContent cbBTC notice', () => {
  const cbBtc =
    /will not be credited as\s+Buzz, and only NowPayments, our payment processor, can refund it\./;

  const isAboveAddress = () => {
    const warning = document.querySelector('[data-testid="cbbtc-warning"]');
    const address = page.getByText(/So1111/).element();
    return (
      warning != null &&
      (warning.compareDocumentPosition(address) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  };

  it.each(['base', 'eth', 'BASE'])('is on the %s card', async (network) => {
    renderCard('evm', 'usdc', network);
    await expect.element(page.getByText(cbBtc)).toBeInTheDocument();
    expect(document.body.textContent).toContain('Do not send cbBTC to this address');
    // These panels take other coins.
    expect(document.body.textContent).not.toMatch(/only BTC/i);
    expect(isAboveAddress()).toBe(true);
  });

  it('says to send BTC before warning about cbBTC on the Bitcoin card', async () => {
    renderCard('btc', 'btc');
    await expect.element(page.getByTestId('cbbtc-warning')).toBeInTheDocument();
    const warning = page.getByTestId('cbbtc-warning').element().textContent;
    expect(warning).toMatch(/^Send only BTC on the Bitcoin network.*cbBTC/);
    expect(warning).toMatch(/Only NowPayments, our payment processor, can refund it\./);
    expect(warning).not.toMatch(/Do not send/);
    expect(isAboveAddress()).toBe(true);
  });

  it('is not on another EVM network card', async () => {
    renderCard('evm', 'usdc', 'polygon');
    await expect.element(page.getByText(/So1111/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/cbBTC/);
  });
});

describe('DepositCardContent conversion loss notice', () => {
  it.each([
    ['xmr', 'xmr', 'xmr', 'XMR', 'Small deposits in XMR can lose a few dollars'],
    ['trx', 'usdt', 'trx', 'USDTTRC20', 'Small deposits in USDT on Tron can lose a few dollars'],
  ])('warns on the %s card before the address', async (chain, ticker, network, code, text) => {
    renderCard(chain, ticker, network, code);
    const notice = page.getByText(text);
    await expect.element(notice).toBeVisible();
    const address = page.getByText(/So1111/).element();
    expect(
      notice.element().compareDocumentPosition(address) & Node.DOCUMENT_POSITION_FOLLOWING
    ).not.toBe(0);
  });

  it.each([
    ['usdc', 'base', 'USDCBASE'],
    ['usdt', 'eth', 'USDTERC20'],
  ])('leaves %s on %s alone', async (ticker, network, code) => {
    renderCard('evm', ticker, network, code);
    await expect.element(page.getByText(/So1111/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Small deposits in/);
  });
});
