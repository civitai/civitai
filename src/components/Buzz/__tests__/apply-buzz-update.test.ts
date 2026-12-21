import { describe, expect, it } from 'vitest';
import { applyBuzzUpdate } from '~/components/Buzz/useBuzz';

// A 100 Buzz tip from a 1000 yellow balance. The tip mutation refetches the account and the
// buzz:update signal also arrives; either can land first.
const tip = { balance: 900, delta: -100 };

describe('applyBuzzUpdate', () => {
  it('deducts a tip once when the refetch lands before the signal', () => {
    const refetched = { yellow: 900, blue: 50 };
    expect(applyBuzzUpdate(refetched, 'yellow', tip)).toEqual({ yellow: 900, blue: 50 });
  });

  it('deducts a tip once when the signal lands before the refetch', () => {
    const cached = { yellow: 1000, blue: 50 };
    expect(applyBuzzUpdate(cached, 'yellow', tip)).toEqual({ yellow: 900, blue: 50 });
  });

  it('deducts a tip once when the signal is delivered twice', () => {
    const once = applyBuzzUpdate({ yellow: 1000 }, 'yellow', tip);
    expect(applyBuzzUpdate(once, 'yellow', tip)).toEqual({ yellow: 900 });
  });

  it('leaves an unloaded account unloaded', () => {
    expect(applyBuzzUpdate(undefined, 'yellow', tip)).toBeUndefined();
  });
});
