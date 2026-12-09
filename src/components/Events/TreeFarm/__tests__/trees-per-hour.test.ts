import { describe, expect, it } from 'vitest';
import { addShipsToHour } from '../tree-farm-live';

const series = [
  { hour: '2026-12-09T18', shipped: 4 },
  { hour: '2026-12-09T19', shipped: 2 },
];

describe('addShipsToHour', () => {
  it('adds a push to the hour the series ends on', () => {
    expect(addShipsToHour(series, '2026-12-09T19', 3).at(-1)).toEqual({
      hour: '2026-12-09T19',
      shipped: 5,
    });
  });

  it('starts a new hour when the series ends earlier', () => {
    expect(addShipsToHour(series, '2026-12-09T20', 1)).toEqual([
      ...series,
      { hour: '2026-12-09T20', shipped: 1 },
    ]);
  });

  it('leaves an empty series empty: before the start the server counts nothing', () => {
    expect(addShipsToHour([], '2026-12-09T15', 2)).toEqual([]);
  });

  it('leaves the series alone for an hour it has already passed', () => {
    expect(addShipsToHour(series, '2026-12-09T18', 1)).toBe(series);
  });
});
