/**
 * How far ahead a bounty must end and how long it must run, compared as instants rather than
 * calendar days so a creator's local pick means the same on the form and on the server.
 */
export const BOUNTY_MIN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** A start the form picked a moment ago may have passed by submit; this much slack covers it. */
export const BOUNTY_START_SLACK_MS = 24 * 60 * 60 * 1000;

export const BOUNTY_DEADLINE_TOO_SOON = 'The deadline must be at least 24 hours from now';
export const BOUNTY_RUNS_TOO_SHORT = 'A bounty must run for at least 24 hours';

/** The earliest deadline a bounty may be given: 24 hours from `now`. */
export const earliestBountyDeadline = (now = new Date()) =>
  new Date(now.getTime() + BOUNTY_MIN_WINDOW_MS);

/** True when the bounty runs at least 24 hours from start to deadline. */
export const bountyRunsLongEnough = ({
  startsAt,
  expiresAt,
}: {
  startsAt: Date;
  expiresAt: Date;
}) => expiresAt.getTime() - startsAt.getTime() >= BOUNTY_MIN_WINDOW_MS;
