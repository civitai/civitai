// Web-push dispatch, called by the fan-out worker once per fanned PendingNotification row. Sits
// AFTER the DB write committed and after the opt-out filter, so the only questions left are: which
// of the affected users asked for push on this type, which subscriptions do they hold, and is the
// user under their daily cap.
//
// Payload rendering happens in the main app (POST /api/internal/notifications/render-push) — the
// processor registry that turns type+details into title/body/url only exists there.

import { chunk } from 'lodash-es';
import webPush from 'web-push';
import { REDIS_KEYS, type RedisKeyTemplateCache } from '@civitai/redis';
import { logAxiomError, logToAxiom } from '../lib/server/clients/axiom';
import { mainDbRead, mainDbWrite } from '../lib/server/clients/db';
import { getRedis } from '../lib/server/clients/redis';
import {
  mainAppUrl,
  mainAppWebhookToken,
  pushDailyCap,
  pushEnabled,
  vapidPrivateKey,
  vapidPublicKey,
  vapidSubject,
} from '../env';
import { pushDeliveryTotal } from '../lib/server/metrics';

const MAX_CONSECUTIVE_FAILURES = 10;
/** Body ceiling for the 413 retry — push services reject payloads past ~4KB. */
const TRUNCATED_BODY_LENGTH = 500;
/**
 * The poll loop awaits dispatch before signals and the next pending row, so sends are bounded in
 * both directions: at most this many in flight (a high-fanout notification can't open thousands of
 * sockets), and each send hard-capped by `timeout` (web-push otherwise has none — one hung push
 * service socket would stall ALL fan-out).
 */
const SEND_CONCURRENCY = 10;
const SEND_OPTIONS = { TTL: 60 * 60 * 24, timeout: 10_000 };
/**
 * The render call is the one outbound request in the awaited path that `SEND_OPTIONS.timeout`
 * does NOT cover — node's fetch has no default timeout, so a main-app instance that accepts the
 * connection and never answers would stall `run()` before signals and before the next pending
 * row, i.e. all fan-out, not just push. Same ceiling as a send.
 */
const RENDER_TIMEOUT_MS = 10_000;

/** Bookkeeping is best-effort: a transient main-DB write failure on one device must not abort the
 *  remaining sends for the notification. */
function bestEffort(promise: Promise<unknown>) {
  return promise.catch((e) => logAxiomError(e as Error));
}

let vapidConfigured = false;
function ensureVapid() {
  if (vapidConfigured) return;
  webPush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  vapidConfigured = true;
}

type SubscriptionRow = {
  id: number;
  userId: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  browsingLevel: number | null;
  showNsfw: boolean | null;
  isModerator: boolean | null;
};

/** The settings a push is rendered at; the main app turns them into a browsing level. */
type Reader = Pick<SubscriptionRow, 'browsingLevel' | 'showNsfw' | 'isModerator'>;
const readerOf = ({ browsingLevel, showNsfw, isModerator }: SubscriptionRow): Reader => ({
  browsingLevel,
  showNsfw,
  isModerator,
});
const readerKey = (sub: SubscriptionRow) => JSON.stringify(readerOf(sub));
/**
 * Types whose rendering depends on the reader's level (the main app's article detail fetcher), so
 * they render once per reader group. Every other type renders once, in one call, for everybody; a
 * level-dependent type left off this list renders at level 0, so it hides rather than leaks.
 */
const LEVEL_DEPENDENT_TYPES = new Set(['new-article-from-following']);
const NO_READER: Reader = { browsingLevel: null, showNsfw: null, isModerator: null };

type PushPayload = { title: string; body: string; url: string | null };
const RENDER_BATCH_MAX = 100;

function quotaKey(userId: number) {
  const day = new Date().toISOString().slice(0, 10);
  return `${REDIS_KEYS.SYSTEM.PUSH_QUOTA}:${userId}:${day}` as RedisKeyTemplateCache;
}

/**
 * Returns 'send' while under the cap, 'summary' exactly once when the cap is crossed, then 'skip'
 * for the rest of the day. No redis → 'send': the cap is a courtesy throttle, not a billing gate,
 * and silently dropping every push because redis is down would be the worse failure.
 */
async function checkQuota(userId: number): Promise<'send' | 'summary' | 'skip'> {
  const redis = getRedis();
  if (!redis) return 'send';
  try {
    const key = quotaKey(userId);
    const count = await redis.incrBy(key, 1);
    // 48h: slack past the UTC day boundary; the key is only ever addressed by current UTC date.
    if (count === 1) await redis.expire(key, 60 * 60 * 48);
    if (count <= pushDailyCap) return 'send';
    if (count === pushDailyCap + 1) return 'summary';
    return 'skip';
  } catch (e) {
    logAxiomError(e as Error);
    return 'send';
  }
}

/**
 * One payload per reader, in the order given: what a push may name depends on who reads it (an
 * article above a recipient's level is named as hidden).
 */
async function renderPayloads(
  type: string,
  details: Record<string, any>,
  readers: Reader[]
): Promise<(PushPayload | null)[] | null> {
  try {
    const res = await fetch(
      // encodeURIComponent, not raw: a token containing `&`, `#`, `+` or `%` would otherwise be
      // truncated or mangled into a value the endpoint rejects, and the only symptom is push
      // silently never rendering (renderPayloads returns null for the whole batch on !ok).
      `${mainAppUrl}/api/internal/notifications/render-push?token=${encodeURIComponent(
        mainAppWebhookToken
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notifications: readers.map((reader) => ({ type, details, ...reader })),
        }),
        signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
      }
    );
    if (!res.ok) {
      logToAxiom({
        type: 'error',
        message: 'push render endpoint failed',
        data: { status: res.status, notificationType: type },
      });
      return null;
    }
    const data = (await res.json()) as { results: (PushPayload | null)[] };
    return readers.map((_, i) => data.results[i] ?? null);
  } catch (e) {
    logAxiomError(e as Error);
    return null;
  }
}

/** Affected users who hold a UserPushSetting row for this type, with their live subscriptions. */
async function getTargetSubscriptions(userIds: number[], type: string): Promise<SubscriptionRow[]> {
  const query = await mainDbRead().cancellableQuery<SubscriptionRow>(
    `SELECT ps.id, ps."userId", ps.endpoint, ps.p256dh, ps.auth,
       u."browsingLevel", u."showNsfw", u."isModerator"
     FROM "PushSubscription" ps
     JOIN "UserPushSetting" ups ON ups."userId" = ps."userId" AND ups."type" = $2
     JOIN "User" u ON u.id = ps."userId"
     WHERE ps."userId" = ANY($1::int[])`,
    [userIds, type]
  );
  return await query.result();
}

// Every bookkeeping write below re-asserts `"userId" = <the owner we targeted>` alongside the row
// id. A `PushSubscription` row is keyed on the browser's endpoint, and `upsertPushSubscription`
// REASSIGNS that row to a new `userId` when the same browser subscribes under a different account
// (same device, new login). The dispatcher read its target list before sending, so between the read
// and these writes the row can already belong to someone else — an unqualified `WHERE id = $1`
// would then stamp `lastSuccessAt`, bump a failure streak, or DELETE the new owner's live
// subscription on the strength of a send made for the previous owner. Scoping by userId makes the
// write a no-op in exactly that case, which is the correct outcome: the row is no longer ours.

/**
 * Run a bookkeeping write to COMPLETION and return its rows.
 *
 * 🔴 Awaiting `cancellableQuery` alone is not awaiting the query. It dispatches
 * `connection.query(...)` eagerly and resolves once the statement is SENT, so the outer await
 * returns before the database has answered. A failure then rejects a promise derived inside the
 * helper that nothing is handling — an unhandled rejection, which Node ≥15 turns into a process
 * exit, on the worker that owns all fan-out. `bestEffort` cannot catch it either: the promise it
 * wrapped already resolved. Only `.result()` joins the statement's actual outcome to this caller.
 *
 * The existing "a bookkeeping write failure does not suppress the remaining sends" test passes
 * either way, because its fake pool throws from `cancellableQuery` itself — the one shape
 * production never produces.
 */
async function runWrite<R extends Record<string, any> = Record<string, any>>(
  sql: string,
  params: any[]
): Promise<R[]> {
  const query = await mainDbWrite().cancellableQuery<R>(sql, params);
  return (await query.result()) as R[];
}

async function deleteSubscription(id: number, userId: number) {
  await runWrite(`DELETE FROM "PushSubscription" WHERE id = $1 AND "userId" = $2`, [id, userId]);
}

async function recordSuccess(id: number, userId: number) {
  await runWrite(
    `UPDATE "PushSubscription" SET "lastSuccessAt" = NOW(), "failureCount" = 0
     WHERE id = $1 AND "userId" = $2`,
    [id, userId]
  );
}

/**
 * Increments the failure streak; deletes the row once it hits the ceiling.
 *
 * 🔴 TWO statements, deliberately — this was one data-modifying CTE and the delete half NEVER
 * FIRED. Sub-statements of a single statement share one snapshot and one command id, so an outer
 * `DELETE` cannot remove the row the CTE's `UPDATE` just modified: Postgres skips it and reports
 * `DELETE 0`. Measured on PG 17.11 (and independently on 18.6 in review): a row at
 * `failureCount` 9 reaches 10 and then survives
 * indefinitely, so the ceiling would reap nothing and a permanently-dead endpoint would cost one
 * send per fan-out until the 180-day cleanup job. Conditional, not historical: the CTE shipped in
 * #5043 but push has never been enabled in production, so no send was ever actually wasted. It
 * reads as correct because the CTE's own
 * `SELECT` does return the id — only the DELETE's view of the table is stale. Do not "simplify"
 * this back into one statement.
 */
async function recordFailure(id: number, userId: number) {
  const bumped = await runWrite<{ failureCount: number }>(
    `UPDATE "PushSubscription" SET "failureCount" = "failureCount" + 1
     WHERE id = $1 AND "userId" = $2
     RETURNING "failureCount"`,
    [id, userId]
  );
  // No row ⇒ reassigned or already deleted between the send and now; nothing of ours to reap.
  const failureCount = bumped[0]?.failureCount;
  if (failureCount === undefined || failureCount < MAX_CONSECUTIVE_FAILURES) return;
  await runWrite(
    `DELETE FROM "PushSubscription" WHERE id = $1 AND "userId" = $2 AND "failureCount" >= $3`,
    [id, userId, MAX_CONSECUTIVE_FAILURES]
  );
}

async function sendToSubscription(sub: SubscriptionRow, payload: PushPayload, type: string) {
  const subscription = {
    endpoint: sub.endpoint,
    keys: { p256dh: sub.p256dh, auth: sub.auth },
  };
  const body = JSON.stringify(payload);
  try {
    await webPush.sendNotification(subscription, body, SEND_OPTIONS);
    pushDeliveryTotal.inc({ outcome: 'accepted', type });
    await bestEffort(recordSuccess(sub.id, sub.userId));
  } catch (e: any) {
    const status: number | undefined = e?.statusCode;
    if (status === 404 || status === 410) {
      // The subscription is gone (permission revoked, browser reinstalled). Normal, not an incident.
      pushDeliveryTotal.inc({ outcome: 'expired', type });
      await bestEffort(deleteSubscription(sub.id, sub.userId));
    } else if (status === 429) {
      // Rate limited by the push service — drop this send, keep the subscription.
      pushDeliveryTotal.inc({ outcome: 'rate_limited', type });
    } else if (status === 413) {
      pushDeliveryTotal.inc({ outcome: 'payload_too_large', type });
      logToAxiom({
        type: 'error',
        message: 'push payload too large — payload bug, not a subscription bug',
        data: { bytes: body.length },
      });
      try {
        await webPush.sendNotification(
          subscription,
          JSON.stringify({ ...payload, body: payload.body.slice(0, TRUNCATED_BODY_LENGTH) }),
          SEND_OPTIONS
        );
        pushDeliveryTotal.inc({ outcome: 'accepted', type });
        await bestEffort(recordSuccess(sub.id, sub.userId));
      } catch {
        await bestEffort(recordFailure(sub.id, sub.userId));
      }
    } else {
      pushDeliveryTotal.inc({ outcome: 'failure', type });
      await bestEffort(recordFailure(sub.id, sub.userId));
    }
  }
}

/**
 * Dispatch push for one fanned-out notification. Never throws — push is strictly best-effort and
 * must not break fan-out or signals.
 */
export async function dispatchPush(
  type: string,
  details: Record<string, any>,
  affectedUserIds: number[]
) {
  if (!pushEnabled || affectedUserIds.length === 0) return;
  try {
    ensureVapid();
    const subscriptions = await getTargetSubscriptions(affectedUserIds, type);
    if (subscriptions.length === 0) return;

    const byReader = LEVEL_DEPENDENT_TYPES.has(type);
    const keyOf = (sub: SubscriptionRow) => (byReader ? readerKey(sub) : '');
    const readers = new Map(
      subscriptions.map((sub) => [keyOf(sub), byReader ? readerOf(sub) : NO_READER])
    );
    // render-push takes at most 100 entries a request.
    const rendered: (PushPayload | null)[] = [];
    for (const batch of chunk([...readers.values()], RENDER_BATCH_MAX)) {
      const payloads = await renderPayloads(type, details, batch);
      if (!payloads) return;
      rendered.push(...payloads);
    }
    const payloadByReader = new Map([...readers.keys()].map((key, i) => [key, rendered[i]]));

    const byUser = new Map<number, SubscriptionRow[]>();
    for (const sub of subscriptions) {
      const list = byUser.get(sub.userId) ?? [];
      list.push(sub);
      byUser.set(sub.userId, list);
    }

    const jobs: { sub: SubscriptionRow; payload: PushPayload }[] = [];
    for (const [userId, subs] of byUser) {
      const payload = subs[0] && payloadByReader.get(keyOf(subs[0]));
      if (!payload) continue;
      const quota = await checkQuota(userId);
      if (quota === 'skip') {
        pushDeliveryTotal.inc({ outcome: 'capped', type });
        continue;
      }
      const effective: PushPayload =
        quota === 'summary'
          ? {
              title: 'Civitai',
              body: "You have more notifications waiting — we'll stop pushing for today.",
              url: '/user/notifications',
            }
          : payload;
      for (const sub of subs) jobs.push({ sub, payload: effective });
    }
    for (const batch of chunk(jobs, SEND_CONCURRENCY)) {
      await Promise.all(batch.map((job) => sendToSubscription(job.sub, job.payload, type)));
    }
  } catch (e) {
    logAxiomError(e as Error);
  }
}
