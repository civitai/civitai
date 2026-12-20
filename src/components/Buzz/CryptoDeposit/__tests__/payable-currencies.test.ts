import { describe, expect, it } from 'vitest';
import { payableCurrencies } from '~/components/Buzz/CryptoDeposit/crypto-deposit.constants';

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
