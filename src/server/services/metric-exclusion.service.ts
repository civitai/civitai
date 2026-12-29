import { clickhouse } from '~/server/clickhouse/client';
import { SYSTEM_ACTOR_ID } from '~/server/common/system-actor';
import { logToAxiom } from '~/server/logging/client';
import {
  getMetricsSecondaryWriter,
  insertMetricsSecondary,
} from '~/server/services/metrics-secondary-dual-write';
import { trackModActivity } from '~/server/services/moderator.service';

/**
 * Writes to the `metricExcludedUsers` ClickHouse table: the one place that adds a user to, or
 * removes one from, the set of accounts whose reactions no metric counts. Readers are in
 * `metric-excluded-users.service.ts`. Callers: `/api/admin/reaction-abuse` (`exclude` /
 * `unexclude`) and the signup burst rule (`src/server/rewards/new-account-guard.ts`).
 *
 * Two things filter on the table: the ClickHouse metric aggregates, and apps/event-engine, which
 * mirrors the list into memory so the Redis metric cache and the live metric signals stop counting
 * excluded users too. Forward-only, within ~5 min on the current day. Excluding is reversible and
 * ranking-only (never a ban).
 */

/**
 * How long the audit write may take before it is abandoned as failed.
 *
 * 🔴 Bounding a REJECTION is not bounding a HANG. The bound exists so a wedged `dbWrite` cannot
 * stall any caller after its exclusion has already been committed. Example: the admin route's
 * scheduled caller wraps it in a 30s timeout with retries, so an unbounded audit write would turn a
 * SUCCESSFUL exclusion into a client-side timeout and have each retry re-insert into ClickHouse and
 * write another audit row. The signup burst rule calls this from the reaction reward path, with no
 * retry of its own. Kept well under the route caller's timeout so it fails first, visibly.
 *
 * Because the slow write is abandoned rather than cancelled, `auditRecorded: false` means "not
 * confirmed within the bound", NOT "no row" — a write landing at 6s produces both a row and a
 * failure log. Reporting a row that exists is the safe direction of that trade.
 */
const AUDIT_WRITE_TIMEOUT_MS = 5_000;

type ExcludedUserRow = { userId: number; reason: string; active: 0 | 1 };
export type MetricExclusionResult = { count: number; auditRecorded: boolean };

/**
 * Writes `rows` to `metricExcludedUsers` and returns the rows as written. Throws only if the
 * primary insert does.
 *
 * With dual write on, one `updatedAt` is stamped on every row so the primary and secondary copies
 * are identical: the secondary is synced by comparing (userId, reason, active, updatedAt), so two
 * server-side now() values would never converge. Epoch seconds, not a string: ClickHouse reads a
 * DateTime string in the server's own time zone. `updatedAt` is the ReplacingMergeTree version, so
 * the latest write wins.
 */
async function writeExcludedUsers(
  rows: ExcludedUserRow[],
  source: string
): Promise<Array<ExcludedUserRow & { updatedAt?: number }>> {
  if (!clickhouse) throw new Error('clickhouse client unavailable');
  const secondary = await getMetricsSecondaryWriter();
  const updatedAt = secondary ? Math.floor(Date.now() / 1000) : undefined;
  const values = updatedAt === undefined ? rows : rows.map((r) => ({ ...r, updatedAt }));
  await clickhouse.insert({ table: 'metricExcludedUsers', values, format: 'JSONEachRow' });
  if (secondary)
    await insertMetricsSecondary(secondary, {
      table: 'metricExcludedUsers',
      values,
      source,
    });
  return values;
}

/**
 * The moderator-visible record of an exclusion this module just committed.
 *
 * The activity says WHAT happened; `actorUserId` says WHO. They are deliberately not welded
 * together: `exclude` has automated callers, but `unexclude` is a human reversing a false positive,
 * and naming the activity `auto…` would have recorded that human action as a cron's.
 *
 * 🔴 The ClickHouse write is what actually excludes; this is only its record. So a failure here is
 * REPORTED, never thrown: throwing would fail a call whose exclusion had already applied, telling
 * the caller nothing happened when it did, and inviting a retry that re-inserts. Swallowing it
 * silently is the opposite failure and is the very gap this trail exists to close — so it goes to
 * Axiom AND rides back as `auditRecorded`.
 */
async function recordModAction(
  activity: 'reactionAbuseExclude' | 'reactionAbuseUnexclude',
  userIds: number[],
  actorUserId: number | undefined
): Promise<boolean> {
  try {
    await Promise.race([
      // One row per user: `trackModActivity` UNNESTs the array.
      trackModActivity(actorUserId ?? SYSTEM_ACTOR_ID, {
        entityType: 'user',
        entityId: userIds,
        activity,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`audit write exceeded ${AUDIT_WRITE_TIMEOUT_MS}ms`)),
          AUDIT_WRITE_TIMEOUT_MS
        ).unref?.()
      ),
    ]);
    return true;
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'reaction-abuse audit write failed',
      message: (e as Error).message,
      details: { activity, userIds, actorUserId: actorUserId ?? SYSTEM_ACTOR_ID },
    });
    return false;
  }
}

/**
 * Stops counting `userIds`' reactions in metrics (active=1), then records a `reactionAbuseExclude`
 * ModActivity per user, attributed to `actorUserId` or the system actor. Idempotent. `reason` is
 * kept on the ClickHouse row — ModActivity has no free-text column. Throws only if the ClickHouse
 * write does (or there is no ClickHouse client); an audit failure is reported in `auditRecorded`.
 * `writer` names the caller in the secondary dual write's logs.
 */
export async function excludeUsersFromMetrics({
  userIds,
  reason,
  actorUserId,
  writer = 'reaction-abuse',
}: {
  userIds: number[];
  reason: string;
  actorUserId?: number;
  writer?: 'reaction-abuse' | 'signup-burst';
}): Promise<MetricExclusionResult> {
  const values = await writeExcludedUsers(
    userIds.map((userId) => ({ userId, reason, active: 1 })),
    `${writer} exclude`
  );
  const auditRecorded = await recordModAction('reactionAbuseExclude', userIds, actorUserId);
  return { count: values.length, auditRecorded };
}

/** The `reason` the signup burst rule writes; `liftSignupBurstExclusion` lifts only rows with it. */
export const SIGNUP_BURST_EXCLUSION_REASON = 'auto: signup burst';

/** `userId`'s live `metricExcludedUsers` row (latest wins), or null when it has none. */
async function liveExclusion(userId: number) {
  if (!clickhouse) throw new Error('clickhouse client unavailable');
  const [row] = await clickhouse.$query<{ active: number | string; reason: string }>`
    SELECT active, reason FROM metricExcludedUsers FINAL WHERE userId = ${userId}
  `;
  return row ? { active: Number(row.active) === 1, reason: row.reason } : null;
}

/**
 * The signup burst rule's exclusion. Skips the write when the account is already excluded for
 * another reason: rows are versioned per user, so writing the burst reason over a live
 * reaction-abuse exclusion would let `liftSignupBurstExclusion` later lift that one too.
 * Returns whether it wrote. Throws if ClickHouse does.
 */
export async function excludeForSignupBurst(userId: number): Promise<boolean> {
  if ((await liveExclusion(userId))?.active) return false;
  await excludeUsersFromMetrics({
    userIds: [userId],
    reason: SIGNUP_BURST_EXCLUSION_REASON,
    writer: 'signup-burst',
  });
  return true;
}

/**
 * Lifts `userId`'s metric exclusion only while its live row is the signup burst rule's own: a
 * moderator re-enabling a burst-flagged account reverses both of the rule's writes. Any other live
 * exclusion (a reaction-abuse verdict, a manual one) is left alone. Returns whether it lifted.
 * Throws if ClickHouse does.
 */
export async function liftSignupBurstExclusion({
  userId,
  actorUserId,
}: {
  userId: number;
  actorUserId: number;
}): Promise<boolean> {
  const row = await liveExclusion(userId);
  if (!row?.active || row.reason !== SIGNUP_BURST_EXCLUSION_REASON) return false;
  await unexcludeUsersFromMetrics({ userIds: [userId], actorUserId });
  return true;
}

/** Reverses `excludeUsersFromMetrics` (inserts active=0; latest row wins). Audited the same way. */
export async function unexcludeUsersFromMetrics({
  userIds,
  actorUserId,
}: {
  userIds: number[];
  actorUserId?: number;
}): Promise<MetricExclusionResult> {
  const values = await writeExcludedUsers(
    userIds.map((userId) => ({ userId, reason: 'unexclude', active: 0 })),
    'reaction-abuse unexclude'
  );
  const auditRecorded = await recordModAction('reactionAbuseUnexclude', userIds, actorUserId);
  return { count: values.length, auditRecorded };
}
