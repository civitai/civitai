import { describe, expect, it } from 'vitest';
import { getStripeCurrencyDisplay } from '~/utils/string-helpers';

// The plan-change confirm shows the amount the member is charged, from Stripe minor units.
describe('getStripeCurrencyDisplay', () => {
  it('shows a zero-decimal currency without dividing by 100', () => {
    expect(getStripeCurrencyDisplay(1500, 'jpy')).toBe('¥1,500');
  });

  it('formats a currency outside its own map in that currency, not as dollars', () => {
    const shown = getStripeCurrencyDisplay(1990, 'BRL');
    expect(shown).toContain('R$');
    expect(shown).toContain('19.90');
  });
});
