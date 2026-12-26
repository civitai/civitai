// @vitest-environment happy-dom
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TrpcModule from '~/utils/trpc';

const act = (React as unknown as { act: typeof actType }).act;

// The hook is mounted on every page for every signed-in user. The supported-currency list is only
// used to name the currency in a deposit toast, so it must not be requested on mount.

const { signal, spies } = vi.hoisted(() => ({
  signal: { handler: undefined as undefined | ((data: unknown) => Promise<void> | void) },
  spies: {
    useQuery: vi.fn(() => ({ data: undefined })),
    getData: vi.fn(),
    fetch: vi.fn(),
    invalidateHistory: vi.fn(),
    invalidateAccount: vi.fn(),
    showNotification: vi.fn(),
  },
}));

vi.mock('~/components/Signals/SignalsProvider', () => ({
  useSignalConnection: (_message: string, handler: (data: unknown) => void) => {
    signal.handler = handler;
  },
}));
vi.mock('@mantine/notifications', () => ({ showNotification: spies.showNotification }));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 1 }) }));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  // A stable utils object: the proxy's default mints a fresh spy per read, which cannot be asserted.
  const utils = {
    nowPayments: {
      getDepositHistory: { invalidate: spies.invalidateHistory },
      getSupportedCurrencies: { getData: spies.getData, fetch: spies.fetch },
    },
    buzz: { getBuzzAccount: { invalidate: spies.invalidateAccount } },
  };
  return {
    ...(await importOriginal<typeof TrpcModule>()),
    trpc: makeTrpcProxy(
      { 'nowPayments.getSupportedCurrencies': { useQuery: spies.useQuery } },
      { useUtils: () => utils }
    ),
  };
});

import {
  currencyDisplayName,
  useCryptoDepositSignal,
} from '~/components/Signals/CryptoDepositSignal';

const USDC = {
  ticker: 'usdc',
  networks: [
    { code: 'usdcmatic', ticker: null, network: 'matic' },
    { code: 'usdcsol', ticker: null, network: 'sol' },
  ],
};
const BTC = { ticker: 'btc', networks: [{ code: 'btc', ticker: null, network: 'btc' }] };
const CURRENCIES = [USDC, BTC] as unknown as Parameters<typeof currencyDisplayName>[0];

let container: HTMLDivElement;
let root: Root;

function Probe() {
  useCryptoDepositSignal();
  return null;
}

const deposit = (currency: string) =>
  act(async () => {
    await signal.handler!({
      paymentId: 'p',
      status: 'finished',
      amount: 1,
      currency,
      outcomeAmount: 2,
    });
  });

const toastMessage = () =>
  (spies.showNotification.mock.calls.at(-1)?.[0] as { message: string } | undefined)?.message;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  for (const spy of Object.values(spies)) spy.mockReset();
  spies.useQuery.mockReturnValue({ data: undefined });
  container = document.createElement('div');
  root = createRoot(container);
  act(() => root.render(React.createElement(Probe)));
});

afterEach(() => {
  act(() => root.unmount());
});

describe('useCryptoDepositSignal', () => {
  it('does not request the supported-currency list on mount', () => {
    expect(spies.useQuery).not.toHaveBeenCalled();
    expect(spies.getData).not.toHaveBeenCalled();
    expect(spies.fetch).not.toHaveBeenCalled();
  });

  it('names the currency from the cached list when a deposit arrives, without a fetch', async () => {
    spies.getData.mockReturnValue(CURRENCIES);
    await deposit('USDCMATIC');
    expect(spies.fetch).not.toHaveBeenCalled();
    expect(toastMessage()).toBe('You received 2,000 Buzz from your USDC on Polygon deposit.');
    expect(spies.invalidateHistory).toHaveBeenCalledTimes(1);
    expect(spies.invalidateAccount).toHaveBeenCalledTimes(1);
  });

  it('fetches the list once a deposit arrives when nothing has loaded it', async () => {
    spies.getData.mockReturnValue(undefined);
    spies.fetch.mockResolvedValue(CURRENCIES);
    await deposit('btc');
    expect(spies.fetch).toHaveBeenCalledTimes(1);
    expect(toastMessage()).toBe('You received 2,000 Buzz from your BTC deposit.');
  });

  it('falls back to the bare code when the list cannot be read', async () => {
    spies.getData.mockReturnValue(undefined);
    spies.fetch.mockRejectedValue(new Error('down'));
    await deposit('usdcsol');
    expect(toastMessage()).toBe('You received 2,000 Buzz from your USDCSOL deposit.');
  });
});

describe('currencyDisplayName', () => {
  it('adds the network only when the ticker has more than one', () => {
    expect(currencyDisplayName(CURRENCIES, 'usdcsol')).toBe('USDC on Solana');
    expect(currencyDisplayName(CURRENCIES, 'BTC')).toBe('BTC');
  });

  it('is the upper-cased code for an unknown currency or no list', () => {
    expect(currencyDisplayName(CURRENCIES, 'xmr')).toBe('XMR');
    expect(currencyDisplayName(undefined, 'eth')).toBe('ETH');
  });
});
