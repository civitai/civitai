import { describe, expect, it } from 'vitest';
import { NOWPayments } from '~/server/http/nowpayments/nowpayments.schema';

describe('fullCurrenciesResponseSchema available_for_payment', () => {
  // One parse covers every coin NowPayments lists, so an odd value on any of them must not fail
  // the deposit page's whole currency list.
  it('reads an unexpected value as unknown instead of failing the list', () => {
    const parsed = NOWPayments.fullCurrenciesResponseSchema.parse({
      currencies: [
        { code: 'usdcop', name: 'USDC', available_for_payment: false },
        { code: 'odd', name: 'Odd', available_for_payment: 'true' },
      ],
    });

    expect(parsed.currencies.map((c) => c.available_for_payment)).toEqual([false, null]);
  });
});
