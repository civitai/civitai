import { describe, expect, it } from 'vitest';
import { embedIds, moneyOrCallbacks } from '../minor-embed';

// Desk, 2026-12-03: train_scan stays out of this run's embed (data minimisation); the list must be exact.
const csv = [
  'imageId,set,y,animeLabel,negSource,fold',
  '3,eval,1,,,0',
  '1,train,1,,,1',
  '2,train,0,,scanner,2',
  '2,train_scan,0,anime,,',
  '9,train_scan,1,anime,,',
  '5,eval_deleted,1,,,',
].join('\n');

describe('embedIds', () => {
  it('embeds only the named sets, so a scan-only id never reaches the embed list', () => {
    expect(embedIds(csv, { only: ['eval', 'train'], expect: 3 })).toEqual([1, 2, 3]);
  });

  it('refuses to start when the list is not exactly the expected size', () => {
    expect(() => embedIds(csv, { only: ['eval', 'train'], expect: 4 })).toThrow(
      'embed list has 3 ids, expected exactly 4'
    );
  });

  it('embeds every id when no set is named', () => {
    expect(embedIds(csv)).toEqual([1, 2, 3, 5, 9]);
  });
});

// The exit-4 charge guard, fed canned workflow responses: no workflow is submitted and no Buzz is spent.
describe('moneyOrCallbacks (the exit-4 guard)', () => {
  it('fires on a non-empty transactions list', () => {
    const wf = { id: 'wf', transactions: { list: [{ type: 'debit', amount: 1 }] } };
    expect(moneyOrCallbacks(wf)).toEqual({
      currencies: [],
      transactions: { list: [{ type: 'debit', amount: 1 }] },
      callbacks: [],
    });
  });

  it('fires on a currency or a callback alone', () => {
    expect(moneyOrCallbacks({ currencies: ['buzz'] })).not.toBeNull();
    expect(moneyOrCallbacks({ callbacks: [{ url: 'x' }] })).not.toBeNull();
  });

  it('stays quiet on the empty shapes a free workflow returns', () => {
    expect(
      moneyOrCallbacks({ currencies: [], transactions: { list: [] }, callbacks: [] })
    ).toBeNull();
    expect(moneyOrCallbacks({})).toBeNull();
  });
});
