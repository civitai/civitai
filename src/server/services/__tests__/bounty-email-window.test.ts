import { describe, expect, it } from 'vitest';
import { bountyEmailWindow } from '~/server/services/bounty-schedule';

// The daily prepare-bounties job emails an owner when their bounty has ended, then again a day later
// to award it. It used to match `expiresAt` to the run's exact instant, which only worked while the
// column held a date; with a time of day it matched nothing.
const HOUR = 60 * 60 * 1000;
const inWindow = (at: Date, w: { gt: Date; lte: Date }) => at > w.gt && at <= w.lte;

describe('the daily bounty email windows', () => {
  const firstRun = new Date('2031-05-01T23:00:00.000Z');
  const runs = [0, 1, 2, 3, 4].map((day) => new Date(firstRun.getTime() + day * 24 * HOUR));

  it.each(['09:41', '23:00', '23:01', '00:00'])(
    'a bounty that ends at %s is emailed once as ended and once for the award reminder, the day after',
    (time) => {
      const endsAt = new Date(`2031-05-02T${time}:00.000Z`);

      const ended = runs.filter((now) => inWindow(endsAt, bountyEmailWindow('ended', now)));
      const reminded = runs.filter((now) => inWindow(endsAt, bountyEmailWindow('reminder', now)));

      expect(ended).toHaveLength(1);
      expect(reminded).toEqual([new Date(ended[0].getTime() + 24 * HOUR)]);
    }
  );
});
