import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import {
  MISSED_DIGEST_DEFAULT_ON_FROM,
  MISSED_DIGEST_EMAIL_TYPE,
  MISSED_DIGEST_OPT_IN_TYPE,
  MISSED_DIGEST_STATE_COLUMNS,
  type MissedDigestState,
} from '~/server/notifications/missed-digest.constants';

// The weekly digest's per-user setting: its read and its write. A leaf module on purpose (the db and
// flag clients and the digest constants only): the settings service and the unsubscribe both import it,
// and importing it from notification-email.service instead pulls the settings service into the
// email templates' import cycle.

/** What a segment on either digest flag can match on. */
export const digestFliptContext = (userId: number, isModerator: boolean) => ({
  userId: String(userId),
  isModerator: String(isModerator),
});

/** Whether the weekly digest is on for this user. An opt-out row wins over everything. */
export async function isMissedDigestOn(
  userId: number,
  { createdAt, optedOut, optedIn, isModerator }: MissedDigestState
) {
  if (optedOut) return false;
  if (optedIn || createdAt.getTime() >= MISSED_DIGEST_DEFAULT_ON_FROM.getTime()) return true;
  return isFlipt(
    FLIPT_FEATURE_FLAGS.MISSED_NOTIFICATION_DIGEST_OLDER_ACCOUNTS,
    String(userId),
    digestFliptContext(userId, isModerator)
  );
}

/**
 * Turns the weekly digest on or off for one user, in one statement: on deletes the opt-out row and
 * writes the opt-in row, off does the reverse (see missed-digest.constants). Returns true when this
 * call wrote its row (false when it was already there, or the user does not exist).
 */
export async function setMissedDigestEmail(userId: number, enabled: boolean) {
  const [remove, add] = enabled
    ? [MISSED_DIGEST_EMAIL_TYPE, MISSED_DIGEST_OPT_IN_TYPE]
    : [MISSED_DIGEST_OPT_IN_TYPE, MISSED_DIGEST_EMAIL_TYPE];
  const inserted = await dbWrite.$executeRaw`
    WITH removed AS (
      DELETE FROM "UserEmailNotificationOptOut" WHERE "userId" = ${userId} AND "type" = ${remove}
    )
    INSERT INTO "UserEmailNotificationOptOut" ("userId", "type")
    SELECT ${userId}, ${add}
    WHERE EXISTS (SELECT 1 FROM "User" WHERE id = ${userId})
    ON CONFLICT DO NOTHING`;
  return inserted > 0;
}

/**
 * Whether the weekly digest is on for this user, read on the primary so a toggle made a moment ago
 * already shows. False for a user that does not exist.
 */
export async function getMissedDigestEmailOn(userId: number) {
  const [row] = await dbWrite.$queryRaw<MissedDigestState[]>`
    SELECT ${Prisma.raw(MISSED_DIGEST_STATE_COLUMNS)}
    FROM "User" u
    WHERE u.id = ${userId}`;
  return row ? isMissedDigestOn(userId, row) : false;
}
