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
const EMAIL_RUN_HOUR_UTC = 23;
/** The prepare-bounties schedule; the email windows are anchored on the hour it fires. */
export const BOUNTY_EMAIL_CRON = `0 ${EMAIL_RUN_HOUR_UTC} * * *`;

/**
 * The `expiresAt` range the daily job emails about: bounties that ended in the 24 hours before the
 * latest scheduled run (`ended`) or the 24 hours before that (`reminder`). The range is anchored on
 * that fixed boundary, not on `now`, so a late or retried run leaves no gap and no overlap.
 */
export function bountyEmailWindow(kind: 'ended' | 'reminder', now: Date) {
  const sameDayRun = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    EMAIL_RUN_HOUR_UTC
  );
  const anchor = sameDayRun <= now.getTime() ? sameDayRun : sameDayRun - DAY_MS;
  const end = kind === 'ended' ? anchor : anchor - DAY_MS;
  return { gt: new Date(end - DAY_MS), lte: new Date(end) };
}
