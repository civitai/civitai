import { throwBadRequestError } from '~/server/utils/errorHandling';

/** A bounty is listed from creation, but takes entries and Buzz only once `startsAt` has passed. */
export function assertBountyStarted({ startsAt }: { startsAt: Date }) {
  if (startsAt > new Date())
    throw throwBadRequestError(
      `This bounty has not started yet. It starts ${startsAt
        .toISOString()
        .slice(0, 16)
        .replace('T', ' ')} UTC.`
    );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The `expiresAt` range the daily job emails about: bounties that ended in the last 24 hours
 * (`ended`) or 24 to 48 hours ago (`reminder`). Each ending falls in exactly one run's window per
 * kind, whatever time of day it is, because the job runs every 24 hours.
 */
export function bountyEmailWindow(kind: 'ended' | 'reminder', now: Date) {
  const offset = kind === 'ended' ? 0 : DAY_MS;
  return {
    gt: new Date(now.getTime() - offset - DAY_MS),
    lte: new Date(now.getTime() - offset),
  };
}
