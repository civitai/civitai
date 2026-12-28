import { describe, expect, it } from 'vitest';
import {
  cryptoDepositToast,
  currencyDisplayName,
  resolveDepositToast,
} from '~/components/Signals/crypto-deposit-toast';

describe('cryptoDepositToast', () => {
  it.each(['confirming', 'confirmed', 'sending'])(
    'tells the user a %s deposit was detected',
    (status) => {
      expect(cryptoDepositToast(status, 'BTC')).toMatchObject({ title: 'Crypto Deposit Detected' });
    }
  );

  it('tells the user how much Buzz a finished deposit credited', () => {
    expect(cryptoDepositToast('finished', 'USDC', 4.5)).toMatchObject({
      title: 'Crypto Deposit Complete',
      message: 'You received 4,500 Buzz from your USDC deposit.',
    });
  });

  it.each(['waiting', 'failed', 'held', 'buzz_failed'])('shows no toast for %s', (status) => {
    expect(cryptoDepositToast(status, 'BTC')).toBeNull();
  });
});

type Currencies = Parameters<typeof currencyDisplayName>[0];
const CURRENCIES = [
  {
    ticker: 'usdc',
    networks: [
      { code: 'usdcmatic', ticker: null, network: 'matic' },
      { code: 'usdcsol', ticker: null, network: 'sol' },
    ],
  },
  { ticker: 'btc', networks: [{ code: 'btc', ticker: null, network: 'btc' }] },
] as unknown as Currencies;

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

// The deposit signal is mounted on every page for every signed-in user; the currency list is read
// only when an update that gets a toast arrives (PR #13000), not on mount.
describe('resolveDepositToast', () => {
  const finished = (currency: string) => ({ status: 'finished', currency, outcomeAmount: 2 });
  const source = (cached: Currencies | undefined, fetched: () => Promise<Currencies>) => {
    const calls = { fetch: 0 };
    return {
      calls,
      currencies: {
        cached: () => cached,
        fetch: () => {
          calls.fetch++;
          return fetched() as Promise<NonNullable<Currencies>>;
        },
      },
    };
  };

  it('names the currency from the cached list without a fetch', async () => {
    const { calls, currencies } = source(CURRENCIES, () => Promise.reject(new Error('unused')));
    const toast = await resolveDepositToast(finished('USDCMATIC'), currencies);
    expect(toast?.message).toBe('You received 2,000 Buzz from your USDC on Polygon deposit.');
    expect(calls.fetch).toBe(0);
  });

  it('fetches the list once when nothing has loaded it', async () => {
    const { calls, currencies } = source(undefined, () => Promise.resolve(CURRENCIES));
    const toast = await resolveDepositToast(finished('btc'), currencies);
    expect(toast?.message).toBe('You received 2,000 Buzz from your BTC deposit.');
    expect(calls.fetch).toBe(1);
  });

  it('falls back to the bare code when the list cannot be read', async () => {
    const { currencies } = source(undefined, () => Promise.reject(new Error('down')));
    const toast = await resolveDepositToast(finished('usdcsol'), currencies);
    expect(toast?.message).toBe('You received 2,000 Buzz from your USDCSOL deposit.');
  });

  it('does not read the list for an update that gets no toast', async () => {
    const { calls, currencies } = source(undefined, () => Promise.resolve(CURRENCIES));
    expect(
      await resolveDepositToast({ status: 'waiting', currency: 'btc' }, currencies)
    ).toBeNull();
    expect(calls.fetch).toBe(0);
  });
});
