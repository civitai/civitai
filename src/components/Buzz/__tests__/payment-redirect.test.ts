import { afterEach, describe, expect, test, vi } from 'vitest';
import { BUZZ_BALANCE_STORAGE_KEY } from '~/components/Buzz/buzz-balance-reuse';
import { redirectToPayment } from '~/components/Buzz/payment-redirect';

// `replace` and `assign` leave through window.location, which a browser test cannot stub; window
// and its localStorage are stubbed here at the process boundary. `push` is covered by
// `Stripe/payment-redirect.browser.test.tsx`.

const PAY_URL = 'https://commerce.coinbase.com/pay/test-charge';

function stubWindow() {
  const items = new Map<string, string>([[BUZZ_BALANCE_STORAGE_KEY, '{"userId":1}']]);
  const storedAt: Array<[string, string, boolean]> = [];
  const leave = (how: string) => (url: string) =>
    storedAt.push([how, url, items.has(BUZZ_BALANCE_STORAGE_KEY)]);
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    },
    location: { replace: leave('replace'), assign: leave('assign') },
  });
  return storedAt;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('redirectToPayment', () => {
  test.each(['replace', 'assign'] as const)(
    '%s: removes the stored balance before leaving through window.location',
    (how) => {
      const navigations = stubWindow();
      redirectToPayment(PAY_URL, how);
      expect(navigations).toEqual([[how, PAY_URL, false]]);
    }
  );
});
