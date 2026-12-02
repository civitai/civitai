import { afterEach, describe, expect, it } from 'vitest';
import { calendarDay, dateWithoutTimezone } from '~/utils/date-helpers';

/**
 * A bounty's start and expiry are sent as the day its creator picked, read by the server as that UTC
 * day. The picker hands back local midnight, so the day must be read in the viewer's zone.
 */

const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

/** What a date picker returns for a day: local midnight in the current zone. */
const picked = (year: number, month: number, day: number) => new Date(year, month - 1, day);

describe.each(['Europe/Berlin', 'Asia/Tokyo', 'America/Denver', 'UTC'])('in %s', (tz) => {
  it('sends the day that was picked', () => {
    process.env.TZ = tz;
    expect(calendarDay(picked(2026, 11, 17))).toBe('2026-11-17');
    expect(calendarDay(picked(2026, 11, 23))).toBe('2026-11-23');
  });

  it('sends back the stored day unchanged when a bounty is edited', () => {
    process.env.TZ = tz;
    const stored = new Date('2026-11-23T00:00:00.000Z');
    expect(calendarDay(dateWithoutTimezone(stored))).toBe('2026-11-23');
  });
});
