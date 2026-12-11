import { describe, expect, it } from 'vitest';
import { purchaseBuzzQuerySchema } from '~/components/Buzz/purchase-buzz.schema';
import { parseBuzzAmountParam, resolveInitialBuzzSelection } from '~/shared/utils/buzz-charge';

const limits = { minCharge: 500, maxCharge: 99_999_999 };
const preselect = (query: Record<string, unknown>) =>
  resolveInitialBuzzSelection([], purchaseBuzzQuerySchema.parse(query).amount, limits);

describe('/purchase/buzz ?amount=', () => {
  it('preselects 15,000 Buzz', () => {
    expect(preselect({ amount: '15000' })).toMatchObject({ kind: 'custom', buzzAmount: 15_000 });
  });

  it.each([
    ['a repeated param', ['1000', '2000']],
    ['garbage', 'abc'],
    ['negative', '-5000'],
    ['zero', '0'],
    ['absent', undefined],
  ])('falls back to no preselection for %s, without throwing', (_label, amount) => {
    expect(preselect({ amount })).toBeUndefined();
  });

  it('clamps an amount above the maximum charge', () => {
    expect(parseBuzzAmountParam('999999999999', { max: 1_000_000 })).toBe(1_000_000);
  });
});
