/**
 * The weekly email of notifications a user has not seen. It is not a notification type (nothing in
 * the bell, no processor): it is an email-only setting stored in the per-type email opt-out table
 * `UserEmailNotificationOptOut`, under two type keys:
 *
 * - `MISSED_DIGEST_EMAIL_TYPE`: an opt-out row. It always means off, for every account.
 * - `MISSED_DIGEST_OPT_IN_TYPE`: an opt-in row. It turns the digest on for an account created before
 *   `MISSED_DIGEST_DEFAULT_ON_FROM`, which gets nothing without one.
 *
 * Two keys because one cannot carry both meanings: accounts that unsubscribed while the digest was
 * on for everyone already hold a `MISSED_DIGEST_EMAIL_TYPE` row, and it must keep meaning off.
 * Reads go through `isMissedDigestOn` over the columns `MISSED_DIGEST_STATE_COLUMNS` selects: the
 * job (its page read and its re-read before a send), the settings switch's state, and the one-click
 * unsubscribe's "was it on" check (`getMissedDigestEmailOn` in `optOutOfNotificationEmail`). Writes go
 * through `setMissedDigestEmail` (missed-digest-settings.ts): the settings switch and the one-click
 * unsubscribe. Turning the digest on deletes the opt-out row and writes the opt-in row; turning it
 * off does the reverse.
 */
export const MISSED_DIGEST_EMAIL_TYPE = 'missed-notification-digest';
export const MISSED_DIGEST_OPT_IN_TYPE = 'missed-notification-digest-opt-in';
export const MISSED_DIGEST_DISPLAY_NAME = 'Weekly email of notifications you missed';

/**
 * Accounts created at or after this instant get the digest unless they opt out; accounts created
 * before it get it only if they opt in. Fixed, not "deploy time": it must be at or before the deploy
 * that ships it, and an account created between the two just gets the default-on behaviour.
 */
export const MISSED_DIGEST_DEFAULT_ON_FROM = new Date('2026-12-01T01:00:00.000Z');

export type MissedDigestState = {
  /** `User.createdAt`. */
  createdAt: Date;
  /** The user has a `MISSED_DIGEST_EMAIL_TYPE` row. */
  optedOut: boolean;
  /** The user has a `MISSED_DIGEST_OPT_IN_TYPE` row. */
  optedIn: boolean;
};

/** Whether the weekly digest is on for this user. An opt-out row wins over everything. */
export function isMissedDigestOn({ createdAt, optedOut, optedIn }: MissedDigestState) {
  if (optedOut) return false;
  if (optedIn) return true;
  return createdAt.getTime() >= MISSED_DIGEST_DEFAULT_ON_FROM.getTime();
}

/**
 * The columns `isMissedDigestOn` reads, for the user aliased `u`: one SELECT list for the job and the
 * settings read, so the two cannot disagree. Raw SQL text so both query builders can splice it
 * (Kysely `sql.raw`, Prisma `Prisma.raw`); it interpolates only the two type-key constants above,
 * never input.
 */
export const MISSED_DIGEST_STATE_COLUMNS = `u."createdAt",
      EXISTS (
        SELECT 1 FROM "UserEmailNotificationOptOut" o
        WHERE o."userId" = u.id AND o."type" = '${MISSED_DIGEST_EMAIL_TYPE}'
      ) AS "optedOut",
      EXISTS (
        SELECT 1 FROM "UserEmailNotificationOptOut" o
        WHERE o."userId" = u.id AND o."type" = '${MISSED_DIGEST_OPT_IN_TYPE}'
      ) AS "optedIn"`;
