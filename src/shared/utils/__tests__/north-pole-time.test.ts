import { describe, expect, it } from 'vitest';
import {
  bandsNearest,
  northPoleClock,
  skyBandAt,
  skyBlendAt,
} from '~/shared/utils/north-pole-time';

// Boise is UTC-7 in December (MST), so these UTC instants are known Boise wall-clock times.
describe('North Pole time follows Boise', () => {
  it.each([
    ['2026-12-15T14:14:00Z', 7, 'night'],
    ['2026-12-15T14:15:00Z', 7, 'dawn'],
    ['2026-12-15T15:45:00Z', 8, 'day'],
    ['2026-12-15T23:45:00Z', 16, 'dusk'],
    ['2026-12-16T01:00:00Z', 18, 'night'],
  ] as const)('%s is %i:xx in Boise, band %s', (utc, hour, band) => {
    const at = new Date(utc);
    expect(northPoleClock(at).hour).toBe(hour);
    expect(skyBandAt(at)).toBe(band);
  });

  it('falls back to the next band, then the previous, then the opposite', () => {
    expect(bandsNearest('dusk')).toEqual(['dusk', 'night', 'day', 'dawn']);
    expect(bandsNearest('dawn')).toEqual(['dawn', 'day', 'night', 'dusk']);
  });

  it('blends linearly from one band midpoint to the next, all day', () => {
    // Midpoints in Boise time: night 00:37:30, dawn 08:00, day 12:45, dusk 17:22:30.
    // Dawn midpoint 08:00 = 15:00Z; day midpoint 12:45 = 19:45Z; halfway is 10:22:30 = 17:22:30Z.
    expect(skyBlendAt(new Date('2026-12-15T15:00:00Z'))).toEqual({
      from: 'dawn',
      to: 'day',
      blend: 0,
    });
    expect(skyBlendAt(new Date('2026-12-15T17:22:30Z'))).toEqual({
      from: 'dawn',
      to: 'day',
      blend: 0.5,
    });
    // Across midnight: dusk midpoint 17:22:30 to night midpoint 00:37:30 (7h15m); 21:00 is 1/2.
    expect(skyBlendAt(new Date('2026-12-16T04:00:00Z'))).toEqual({
      from: 'dusk',
      to: 'night',
      blend: 0.5,
    });
    // Night midpoint to dawn midpoint, past midnight: 04:18:45 Boise is halfway.
    expect(skyBlendAt(new Date('2026-12-16T11:18:45Z'))).toEqual({
      from: 'night',
      to: 'dawn',
      blend: 0.5,
    });
  });
});
