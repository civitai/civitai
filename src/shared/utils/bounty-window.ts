const HOUR_MS = 60 * 60 * 1000;

/** Minimum run, and minimum distance from now to the deadline, compared as instants. */
export const BOUNTY_MIN_WINDOW_MS = 24 * HOUR_MS;

/** A start the form picked a moment ago may have passed by submit; this much slack covers it. */
export const BOUNTY_START_SLACK_MS = 24 * HOUR_MS;

const minHours = BOUNTY_MIN_WINDOW_MS / HOUR_MS;
export const BOUNTY_DEADLINE_TOO_SOON = `The deadline must be at least ${minHours} hours from now`;
export const BOUNTY_RUNS_TOO_SHORT = `A bounty must run for at least ${minHours} hours`;

export const earliestBountyDeadline = (now = new Date()) =>
  new Date(now.getTime() + BOUNTY_MIN_WINDOW_MS);

export const bountyRunsLongEnough = ({
  startsAt,
  expiresAt,
}: {
  startsAt: Date;
  expiresAt: Date;
}) => expiresAt.getTime() - startsAt.getTime() >= BOUNTY_MIN_WINDOW_MS;

/**
 * The error for a deadline that is too soon, or null. A deadline equal to `current` (the stored one,
 * when editing) is exempt so other edits to a bounty near its end still save.
 */
export const bountyDeadlineError = ({
  expiresAt,
  current,
}: {
  expiresAt: Date;
  current?: Date | null;
}) =>
  expiresAt.getTime() !== current?.getTime() && expiresAt < earliestBountyDeadline()
    ? BOUNTY_DEADLINE_TOO_SOON
    : null;
