import { describe, expect, it } from 'vitest';
import type { SiteStatusOverall, SiteStatusState } from '~/shared/utils/site-status';
import { currentDot, nextSiteStatus } from '~/shared/utils/site-status';

const MIN = 60_000;

/** Feeds one read per minute and returns the dot shown after each. */
function dotsFor(reads: SiteStatusOverall[], start: SiteStatusState | null = null) {
  let state = start;
  return reads.map((overall, i) => {
    state = nextSiteStatus(state, overall, i * MIN);
    return currentDot(state, i * MIN);
  });
}

describe('site status dot', () => {
  it('ignores a single degraded blip', () => {
    expect(dotsFor(['up', 'degraded', 'up'])).toEqual([null, null, null]);
  });

  it('shows yellow on the second consecutive degraded or maintenance read', () => {
    expect(dotsFor(['degraded', 'degraded', 'degraded'])).toEqual([null, 'yellow', 'yellow']);
    expect(dotsFor(['maintenance', 'degraded'])).toEqual([null, 'yellow']);
    expect(dotsFor(['degraded', 'degraded', 'down'])).toEqual([null, 'yellow', 'red']);
  });

  it('shows red on the first down read and lowers only after two reads below it', () => {
    expect(dotsFor(['up', 'down', 'degraded', 'degraded', 'up', 'up'])).toEqual([
      null,
      'red',
      'red',
      'yellow',
      'yellow',
      null,
    ]);
  });

  it('holds the dot through a flapping status page instead of changing every minute', () => {
    expect(dotsFor(['down', 'up', 'down', 'up', 'down'])).toEqual([
      'red',
      'red',
      'red',
      'red',
      'red',
    ]);
  });

  it('shows nothing for unknown, and unknown breaks a yellow streak', () => {
    expect(dotsFor(['unknown', 'degraded', 'unknown', 'degraded'])).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it('drops the dot once the last read is more than 10 minutes old', () => {
    const red = nextSiteStatus(null, 'down', 0);
    expect(currentDot(red, 10 * MIN)).toBe('red');
    expect(currentDot(red, 10 * MIN + 1)).toBeNull();
  });

  it('does not count a degraded read from before a stale gap toward the streak', () => {
    const old = nextSiteStatus(null, 'degraded', 0);
    expect(currentDot(nextSiteStatus(old, 'degraded', 11 * MIN), 11 * MIN)).toBeNull();
  });
});
