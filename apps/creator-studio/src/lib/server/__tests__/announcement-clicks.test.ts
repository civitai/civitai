import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db', () => ({ dbRead: {} }));
vi.mock('$lib/server/clickhouse', () => ({ getClickhouse: vi.fn() }));
vi.mock('$lib/server/cache', () => ({ createCache: vi.fn() }));

import { tallyClicks } from '../announcement-analytics';

const a = { link: '/models/1', linkText: 'First' };
const b = { link: '/models/2', linkText: 'Second' };

describe('tallyClicks', () => {
  it('keeps each link apart and adds them up for the announcement', () => {
    expect(
      tallyClicks(
        [
          { id: '7', ...a, clicks: '2', total: '7' },
          { id: '7', ...b, clicks: '5', total: '7' },
          { id: '8', ...b, clicks: '1', total: '1' },
        ],
        [
          { id: 7, links: [a, b] },
          { id: 8, links: [a, b] },
        ]
      )
    ).toEqual({
      clicks: { 7: 7, 8: 1 },
      linkClicks: { 7: [2, 5], 8: [0, 1] },
      otherClicks: { 7: 0, 8: 0 },
    });
  });

  it('follows a link that moved and never credits its clicks to the one that took its place', () => {
    const rows = [
      { id: 7, ...a, clicks: 40, total: 43 },
      { id: 7, ...b, clicks: 3, total: 43 },
    ];
    expect(tallyClicks(rows, [{ id: 7, links: [b, a] }]).linkClicks).toEqual({ 7: [3, 40] });
    const replaced = { link: '/models/3', linkText: 'Third' };
    expect(tallyClicks(rows, [{ id: 7, links: [replaced, b] }])).toEqual({
      clicks: { 7: 43 },
      linkClicks: { 7: [0, 3] },
      otherClicks: { 7: 40 },
    });
  });

  it('counts a click that names no link in the total only', () => {
    expect(
      tallyClicks(
        [{ id: 7, link: '', linkText: '', clicks: 40, total: 40 }],
        [{ id: 7, links: [a, b] }]
      )
    ).toEqual({ clicks: { 7: 40 }, linkClicks: { 7: [0, 0] }, otherClicks: { 7: 40 } });
  });

  it('takes the shared count of two identical buttons off the remainder once', () => {
    const rows = [
      { id: 7, link: '', linkText: '', clicks: 4, total: 9 },
      { id: 7, ...a, clicks: 5, total: 9 },
    ];
    expect(tallyClicks(rows, [{ id: 7, links: [a, a] }])).toEqual({
      clicks: { 7: 9 },
      linkClicks: { 7: [5, 5] },
      otherClicks: { 7: 4 },
    });
  });

  it('keeps clicks on links that were not read in the total', () => {
    expect(
      tallyClicks([{ id: 7, ...a, clicks: 5, total: 12 }], [{ id: 7, links: [a, b] }])
    ).toEqual({
      clicks: { 7: 12 },
      linkClicks: { 7: [5, 0] },
      otherClicks: { 7: 7 },
    });
  });

  it('matches a link longer than the event carries', () => {
    const long = { link: `/models/1?q=${'x'.repeat(600)}`, linkText: 'Long' };
    const row = { id: 7, link: long.link.slice(0, 500), linkText: 'Long', clicks: 4, total: 4 };
    expect(tallyClicks([row], [{ id: 7, links: [long, b] }]).linkClicks).toEqual({ 7: [4, 0] });
  });
});
