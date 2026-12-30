import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db', () => ({ dbRead: {} }));
vi.mock('$lib/server/clickhouse', () => ({ getClickhouse: vi.fn() }));
vi.mock('$lib/server/cache', () => ({ createCache: vi.fn() }));

import { tallyClicks } from '../announcement-analytics';

describe('tallyClicks', () => {
  it('keeps each link apart and adds them up for the announcement', () => {
    expect(
      tallyClicks([
        { id: '7', linkIndex: 0, clicks: '2' },
        { id: '7', linkIndex: 2, clicks: '5' },
        { id: '8', linkIndex: 1, clicks: '1' },
      ])
    ).toEqual({ clicks: { 7: 7, 8: 1 }, linkClicks: { 7: { 0: 2, 2: 5 }, 8: { 1: 1 } } });
  });

  it('counts a click with no position in the total only, not on the first link', () => {
    expect(
      tallyClicks([
        { id: 7, linkIndex: null, clicks: 40 },
        { id: 7, linkIndex: 0, clicks: 3 },
      ])
    ).toEqual({ clicks: { 7: 43 }, linkClicks: { 7: { 0: 3 } } });
  });
});
