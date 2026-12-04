// Producer "create" path — the settings-filter + PendingNotification upsert. This is the monolith's
// createNotification (src/server/services/notification.service.ts) moved into the process that OWNS the
// notif-DB pools, now able to read the main DB's userNotificationSettings directly (§2b/§2c) instead of
// the monolith reaching across the repo boundary. The queue row it writes is what the fan-out worker
// then picks up — the producer↔consumer contract is the PendingNotification table, unchanged.

import type { CreateNotificationPendingRow } from '@civitai/notifications';
import { mainDbRead, notifDbWrite } from './clients/db';
import { logToAxiom } from './clients/axiom';
import { queryWithRetry } from './db-retry';

export type CreateNotificationResult = {
  /** Recipients that remained after the opt-out filter (0 = nothing queued). */
  queued: number;
};

/**
 * The users among `userIds` with a UserNotificationSettings row for `type`. Treats that row as an
 * opt-out, which is wrong for opt-in types (base.notifications.ts), where it means subscribed.
 */
export async function getOptedOutUserIds(userIds: number[], type: string): Promise<Set<number>> {
  const rows = await queryWithRetry<{ userId: number }>(
    mainDbRead(),
    `SELECT "userId" FROM "UserNotificationSettings" WHERE "userId" = ANY($1::int[]) AND "type" = $2`,
    [userIds, type]
  );
  return new Set(rows.map((r) => r.userId));
}

/**
 * Resolve the recipient set, drop users who opted out of this notification `type`, and UPSERT the
 * PendingNotification queue row. A failure is logged and rethrown, so the route answers 503 and the
 * producer's client retries: the upsert is keyed on `key` and merges recipients, so a retry of a write
 * that did land cannot double-queue. Swallowing it would answer 202 for a notification nobody queued.
 * Producers still never fail on a notification hiccup — their side of the client wraps and logs.
 */
export async function createNotification(
  data: CreateNotificationPendingRow
): Promise<CreateNotificationResult> {
  const userIds = [...(data.userIds ?? [])];
  if (data.userId) userIds.push(data.userId);
  const recipients = [...new Set(userIds)];
  if (recipients.length === 0) return { queued: 0 };

  try {
    // The -1 sentinel is never a real user and is always dropped (matches the monolith).
    const disabled = await getOptedOutUserIds(recipients, data.type);
    const targets = recipients.filter((id) => id !== -1 && !disabled.has(id));
    if (targets.length === 0) return { queued: 0 };

    // UPDATE-first to avoid burning a sequence id when the key already exists; the INSERT ... ON
    // CONFLICT (key) DO UPDATE fallback handles the cross-writer race where another writer inserts the
    // same key between our UPDATE and INSERT. Both merge recipients into a set keyed on `key`, so a
    // retry of a statement that did commit before its connection dropped cannot double-queue.
    const updated = await queryWithRetry<{ id: number }>(
      notifDbWrite(),
      `UPDATE "PendingNotification"
         SET "users" = ARRAY(SELECT DISTINCT unnest("users" || $1::int[])), "lastTriggered" = NOW()
       WHERE "key" = $2
       RETURNING id`,
      [targets, data.key]
    );

    if (updated.length === 0) {
      await queryWithRetry(
        notifDbWrite(),
        `INSERT INTO "PendingNotification" (key, type, category, users, details, "debounceSeconds", "dedupeKey")
         VALUES ($1, $2, $3::"NotificationCategory", $4::int[], $5::jsonb, $6, $7)
         ON CONFLICT (key)
         DO UPDATE SET "users" = ARRAY(SELECT DISTINCT unnest("PendingNotification"."users" || excluded."users")), "lastTriggered" = NOW()`,
        [
          data.key,
          data.type,
          data.category,
          targets,
          JSON.stringify(data.details),
          data.debounceSeconds ?? null,
          data.dedupeKey ?? null,
        ]
      );
    }

    return { queued: targets.length };
  } catch (e) {
    const error = e as Error;
    logToAxiom({
      type: 'warning',
      name: 'Failed to create notification',
      details: { key: data.key },
      message: error.message,
      stack: error.stack,
    });
    throw e;
  }
}
