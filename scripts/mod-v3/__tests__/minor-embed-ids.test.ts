import { describe, expect, it } from 'vitest';
import {
  assertMediaCacheUrl,
  embedIds,
  imageUrl,
  moneyOrCallbacks,
  pickTodo,
} from '../minor-embed';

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

describe('pickTodo', () => {
  // Desk, 2026-12-04: a probe on a chosen recent id as a control, so one bad old id can't decide it.
  it('sends only the picked ids that are not done', () => {
    expect(pickTodo([1, 2, 3, 4], new Set([2]), '4,2')).toEqual([4]);
    expect(pickTodo([1, 2, 3], new Set([2]))).toEqual([1, 3]);
  });

  it('refuses a picked id that is not on the embed list', () => {
    expect(() => pickTodo([1, 2, 3], new Set(), '3,9')).toThrow('not on the embed list');
    expect(() => pickTodo([1, 2, 3], new Set(), '3,')).toThrow('not on the embed list');
  });
});

describe('assertMediaCacheUrl', () => {
  const key = '00000000-0000-0000-0000-000000000000.jpeg';
  it('passes a url built on the one-segment prod base', () => {
    expect(() =>
      assertMediaCacheUrl(imageUrl('https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA', key))
    ).not.toThrow();
  });
  it('refuses a base without its path segment, another host, and a key holding a slash', () => {
    expect(() => assertMediaCacheUrl(imageUrl('https://image.civitai.com', key))).toThrow(
      '3 path segments, need 4'
    );
    expect(() => assertMediaCacheUrl(imageUrl('https://images.example/one', key))).toThrow(
      'host not image.civitai.com'
    );
    expect(() =>
      assertMediaCacheUrl(imageUrl('https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA', `a/${key}`))
    ).toThrow('6 path segments, need 4');
  });
});
