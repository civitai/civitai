import { describe, expect, it } from 'vitest';
import type { TransactionInfo } from '@civitai/orchestration-client';
import { getRefundSummary } from '~/components/ImageGeneration/refund-summary';

const debit = (amount: number, accountType: TransactionInfo['accountType'] = 'green') =>
  ({ type: 'debit', amount, accountType, id: 'd-uuid' } as TransactionInfo);
const credit = (amount: number, accountType: TransactionInfo['accountType'] = 'green') =>
  ({ type: 'credit', amount, accountType, id: 'c-uuid' } as TransactionInfo);

describe('getRefundSummary', () => {
  it('reports a full refund (prod shape: debit + credit, uuid ids)', () => {
    const r = getRefundSummary([debit(108), credit(108)]);
    expect(r).toMatchObject({ state: 'refunded', amount: 108, charged: 108, net: 0 });
    expect(r?.text).toBe('Refunded 108 Green Buzz');
  });

  it('reports a partial refund', () => {
    const r = getRefundSummary([debit(108), credit(54)]);
    expect(r?.state).toBe('partial');
    expect(r?.net).toBe(54);
    expect(r?.text).toBe('Refunded 54 of 108 Green Buzz');
  });

  // A length-priced model (Seed Audio) succeeds after being charged its quote and credited what
  // the output did not use; the card showed the quote until the refund was read on success too.
  it('charges a length-priced run its quote less the unused credit', () => {
    expect(getRefundSummary([debit(1170), credit(1145)])).toMatchObject({
      state: 'partial',
      net: 25,
    });
  });

  it('claims nothing with no credit', () => {
    expect(getRefundSummary([debit(108)])).toBeNull();
    expect(getRefundSummary([])).toBeNull();
    expect(getRefundSummary(undefined)).toBeNull();
  });

  it('uses plain Buzz for mixed or yellow accounts', () => {
    expect(getRefundSummary([debit(10, 'yellow'), credit(10, 'yellow')])?.text).toBe(
      'Refunded 10 Buzz'
    );
    expect(
      getRefundSummary([debit(10), debit(5, 'blue'), credit(10), credit(5, 'blue')])?.text
    ).toBe('Refunded 15 Buzz');
  });

  it('mixed accounts, only one refunded: plain Buzz and a matching denominator', () => {
    const r = getRefundSummary([debit(10), debit(5, 'blue'), credit(10)]);
    expect(r?.state).toBe('partial');
    expect(r?.net).toBe(5);
    expect(r?.text).toBe('Refunded 10 of 15 Buzz');
  });

  it('never reports more than was charged, and ignores a credit with no debit', () => {
    const over = getRefundSummary([debit(108), credit(200)]);
    expect(over?.text).toBe('Refunded 108 Green Buzz');
    expect(over?.net).toBe(0);
    expect(getRefundSummary([credit(50)])).toBeNull();
  });

  it('ignores a zero-amount credit', () => {
    expect(getRefundSummary([debit(10), credit(0)])).toBeNull();
  });

  it('formats thousands and sums multiple entries in one account', () => {
    const r = getRefundSummary([debit(1000), debit(500), credit(1000), credit(500)]);
    expect(r).toMatchObject({ state: 'refunded', amount: 1500, charged: 1500, net: 0 });
    expect(r?.text).toBe('Refunded 1,500 Green Buzz');
  });

  it('labels a single blue account', () => {
    expect(getRefundSummary([debit(5, 'blue'), credit(5, 'blue')])?.text).toBe(
      'Refunded 5 Blue Buzz'
    );
  });
});
