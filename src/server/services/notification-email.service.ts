import { dbRead, dbWrite } from '~/server/db/client';
import { signEmailLink, verifyEmailLinkSignature } from '~/server/email/link-signing';
import { notificationEmail } from '~/server/email/templates/notification.email';
import { logToAxiom } from '~/server/logging/client';
import type { BareNotification } from '~/server/notifications/base.notifications';
import { populateNotificationDetails } from '~/server/notifications/detail-fetchers';
import {
  isMissedDigestOn,
  MISSED_DIGEST_EMAIL_TYPE,
  MISSED_DIGEST_OPT_IN_TYPE,
  type MissedDigestState,
} from '~/server/notifications/missed-digest.constants';
import {
  getNotificationMessage,
  isEmailNotificationType,
  notificationProcessors,
} from '~/server/notifications/utils.notifications';
import { REDIS_KEYS, type RedisKeyTemplateCache } from '~/server/redis/client';
import { takeClusterWindowCount } from '~/server/utils/cluster-window-count';
import { createTtlMemo } from '~/server/utils/ttl-memoize';
import { getBaseUrl } from '~/server/utils/url-helpers';

/** `KeyValue` row that turns notification email on. Anything but JSON `true` leaves it off. */
export const NOTIFICATION_EMAIL_ENABLED_KEY = 'notification-email-enabled';
export const NOTIFICATION_EMAIL_USER_DAILY_CAP = 20;
export const NOTIFICATION_EMAIL_TYPE_HOURLY_CAP = 500;

const enabledMemo = createTtlMemo(async () => {
  const row = await dbRead.keyValue.findUnique({ where: { key: NOTIFICATION_EMAIL_ENABLED_KEY } });
  return row?.value === true;
}, 60 * 1000);

export async function isNotificationEmailEnabled() {
  try {
    return await enabledMemo();
  } catch {
    return false;
  }
}
export const clearNotificationEmailEnabledCache = () => enabledMemo.clear();

// The signer lives in ~/server/email/link-signing so the email templates can sign their links
// without importing this service (which imports a template).
export { signEmailLink, verifyEmailLinkSignature };

const unsubscribeMessage = (userId: number, type: string) =>
  `notification-email-unsubscribe:${userId}:${type}`;

export function getEmailUnsubscribeUrl(userId: number, type: string) {
  const params = new URLSearchParams({
    u: String(userId),
    t: type,
    s: signEmailLink(unsubscribeMessage(userId, type)),
  });
  return `${getBaseUrl()}/api/notifications/email-unsubscribe?${params}`;
}

export function verifyEmailUnsubscribe(userId: number, type: string, sig: string) {
  return verifyEmailLinkSignature(unsubscribeMessage(userId, type), sig);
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
    SELECT u."createdAt",
      EXISTS (
        SELECT 1 FROM "UserEmailNotificationOptOut" o
        WHERE o."userId" = u.id AND o."type" = ${MISSED_DIGEST_EMAIL_TYPE}
      ) AS "optedOut",
      EXISTS (
        SELECT 1 FROM "UserEmailNotificationOptOut" o
        WHERE o."userId" = u.id AND o."type" = ${MISSED_DIGEST_OPT_IN_TYPE}
      ) AS "optedIn"
    FROM "User" u
    WHERE u.id = ${userId}`;
  return row ? isMissedDigestOn(row) : false;
}

/** Returns true when this call turned the email off, false when it was already off. */
export async function optOutOfNotificationEmail(userId: number, type: string) {
  if (type === MISSED_DIGEST_EMAIL_TYPE) {
    // Off is not "no row" for an older account, so whether this call changed anything is read
    // first: an older account that never opted in was already off.
    const wasOn = await getMissedDigestEmailOn(userId);
    await setMissedDigestEmail(userId, false);
    return wasOn;
  }
  const inserted = await dbWrite.$executeRaw`
    INSERT INTO "UserEmailNotificationOptOut" ("userId", "type")
    SELECT ${userId}, ${type}
    WHERE EXISTS (SELECT 1 FROM "User" WHERE id = ${userId})
    ON CONFLICT DO NOTHING`;
  return inserted > 0;
}

/** One more send in the key's window. Throws on a Redis error. */
async function bump(key: RedisKeyTemplateCache, ttlSeconds: number) {
  return takeClusterWindowCount('notificationEmailQuota', key, ttlSeconds);
}

/** False once the type has sent its hourly ceiling. */
async function underTypeCap(type: string) {
  const hour = new Date().toISOString().slice(0, 13);
  const count = await bump(
    `${REDIS_KEYS.SYSTEM.NOTIFICATION_EMAIL_TYPE_QUOTA}:${type}:${hour}`,
    60 * 60 * 2
  );
  if (count === NOTIFICATION_EMAIL_TYPE_HOURLY_CAP + 1)
    logToAxiom({
      name: 'notification-email',
      type: 'error',
      message: 'per-type hourly email cap tripped; sending stopped for the rest of the hour',
      notificationType: type,
    });
  return count <= NOTIFICATION_EMAIL_TYPE_HOURLY_CAP;
}

async function underUserCap(userId: number) {
  const day = new Date().toISOString().slice(0, 10);
  const count = await bump(
    `${REDIS_KEYS.SYSTEM.NOTIFICATION_EMAIL_USER_QUOTA}:${userId}:${day}`,
    60 * 60 * 48
  );
  return count <= NOTIFICATION_EMAIL_USER_DAILY_CAP;
}

type Recipient = { id: number; email: string };

export type NotificationEmailOutcome = {
  sent: number;
  skipped: 'disabled' | 'not-email-type' | 'unrenderable' | null;
  capped: number;
  failed: number;
};

/** Redis down → nothing is sent: a flood is worse than a gap, and the bell still carries it. */
export async function sendNotificationEmails({
  type,
  details,
  userIds,
}: {
  type: string;
  details: Record<string, unknown>;
  userIds: number[];
}): Promise<NotificationEmailOutcome> {
  const outcome: NotificationEmailOutcome = { sent: 0, skipped: null, capped: 0, failed: 0 };
  if (!isEmailNotificationType(type)) return { ...outcome, skipped: 'not-email-type' };
  if (!(await isNotificationEmailEnabled())) return { ...outcome, skipped: 'disabled' };
  if (userIds.length === 0) return outcome;

  const [bare]: BareNotification[] = [{ id: 0, type, details }];
  await populateNotificationDetails([bare], { showSfwFace: true });
  const prepared = getNotificationMessage(bare);
  if (!prepared?.message) return { ...outcome, skipped: 'unrenderable' };
  const typeName = notificationProcessors[type]?.displayName ?? 'Civitai';

  // Primary, not replica: an opt-out written a moment ago must already hold.
  const recipients = await dbWrite.$queryRaw<Recipient[]>`
    SELECT u.id, u.email
    FROM "User" u
    WHERE u.id = ANY(${userIds}::int[])
      AND u.email IS NOT NULL
      AND u."deletedAt" IS NULL
      AND u."bannedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "UserEmailNotificationOptOut" o WHERE o."userId" = u.id AND o."type" = ${type}
      )`;

  for (const recipient of recipients) {
    try {
      if (!(await underTypeCap(type)) || !(await underUserCap(recipient.id))) {
        outcome.capped++;
        continue;
      }
      await notificationEmail.send({
        to: recipient.email,
        typeName,
        message: prepared.message,
        url: prepared.url,
        btnLabel: prepared.emailButtonLabel,
        byline: prepared.byline,
        unsubscribeUrl: getEmailUnsubscribeUrl(recipient.id, type),
      });
      outcome.sent++;
    } catch (error) {
      outcome.failed++;
      logToAxiom({
        name: 'notification-email',
        type: 'error',
        message: 'notification email could not be sent',
        notificationType: type,
        userId: recipient.id,
        // Never the error message: a rejected send names the recipient's address.
        error: (error as Error)?.name,
      });
    }
  }
  return outcome;
}
