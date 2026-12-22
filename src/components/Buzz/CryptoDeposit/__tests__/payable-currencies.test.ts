import { describe, expect, it } from 'vitest';
import {
  correctedSelection,
  payableCurrencies,
} from '~/components/Buzz/CryptoDeposit/crypto-deposit.constants';

const net = (code: string, availableForPayment?: boolean) => ({ code, availableForPayment });

describe('payableCurrencies', () => {
  it('hides a coin only when NowPayments says it is unavailable', () => {
    const groups = [
      { ticker: 'usdc', networks: [net('usdcop', false), net('usdcbase', true), net('usdcsol')] },
    ];

    expect(payableCurrencies(groups)[0].networks.map((n) => n.code)).toEqual([
      'usdcbase',
      'usdcsol',
    ]);
  });

  it('drops a ticker with no payable network left', () => {
    const groups = [
      { ticker: 'usdc', networks: [net('usdcop', false)] },
      { ticker: 'btc', networks: [net('btc')] },
    ];

    expect(payableCurrencies(groups).map((g) => g.ticker)).toEqual(['btc']);
  });
});

describe('correctedSelection', () => {
  type Coin = { code: string; chain: string; availableForPayment?: boolean };
  type Group = { ticker: string; networks: Coin[] };
  const coin = (code: string, chain: string): Coin => ({ code, chain });
  const payable = payableCurrencies<Group>([
    {
      ticker: 'usdc',
      networks: [{ ...coin('usdcop', 'evm'), availableForPayment: false }, coin('usdcbase', 'evm')],
    },
    { ticker: 'btc', networks: [coin('btc', 'btc')] },
  ]);

  it('moves the pick off a hidden network to a payable one of the same ticker', () => {
    expect(correctedSelection(payable, 'usdc', 'usdcop')).toMatchObject({
      ticker: 'usdc',
      network: { code: 'usdcbase' },
    });
  });

  it('moves off a ticker whose every network is hidden', () => {
    const onlyBtc = payable.filter((g) => g.ticker === 'btc');
    expect(correctedSelection(onlyBtc, 'usdc', 'usdcbase')).toMatchObject({
      ticker: 'btc',
      network: { code: 'btc', chain: 'btc' },
    });
  });

  it('leaves a payable selection, and an empty list, alone', () => {
    expect(correctedSelection(payable, 'usdc', 'usdcbase')).toBeNull();
    expect(correctedSelection([], 'usdc', 'usdcbase')).toBeNull();
  });
});
