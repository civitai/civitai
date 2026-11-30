import { describe, expect, it } from 'vitest';
import { bandsNearest, northPoleClock, skyBandAt } from '~/shared/utils/north-pole-time';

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
});
