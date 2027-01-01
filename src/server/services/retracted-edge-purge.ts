import { Prisma } from '@prisma/client';
import { groupBy, uniq } from 'lodash-es';
import { env } from '~/env/server';
import {
  filePurgePrefix,
  metRateLimit,
  PURGE_BATCH_SIZE,
  PURGE_TIMEOUT_MS,
  purgeUrlsOrThrow,
  unpurgedUrls,
} from '~/server/cloudflare/client';
import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';

/**
 * What a purge belongs to. `retention` is a delete queued with the `retention` mark. Stored in
 * the queue, so a version that does not know a value must still handle the row.
 */
export type PurgeBy = 'takedown' | 'takedown-retry' | 'hard-delete' | 'retention';

/** The least time from a request to the next spaced one: the queue's, and a takedown's own urls'. */
const QUEUE_SPACING_MS = 1_000;
const DIRECT_SPACING_MS = 200;

/** A queued purge is dropped only past this age and after this many failed resends. */
const RETRY_FOR_HOURS = 48;
const MIN_ATTEMPTS_TO_GIVE_UP = 5;
const MAX_BACKOFF_MINUTES = 60;
/** The wait after a first failure, and after one that costs no attempt. */
const FIRST_RETRY_MINUTES = 2;
const CLAIM_MINUTES = 5;

let lastBusyAt = 0;

/** Whether a purge failure met a 429. Remembered, so the queue holds off in the same run. */
export function noteEdgePurgeBusy(error: unknown) {
  const busy = metRateLimit(error);
  if (busy) lastBusyAt = Date.now();
  return busy;
}

/** Joined into one send, which goes out in requests of `PURGE_BATCH_SIZE`. */
const MAX_URLS_PER_SEND = 500;
/** No send is claimed later than this after the job's run started, unless `MIN_RUN_MS` allows longer. */
const RUN_ENDS_AFTER_MS = 50_000;
/** What the queue gets when the steps before it took most of the run. */
const MIN_RUN_MS = 10_000;
/** What the pace allows in a whole run, whatever the setting says. */
const maxUrlsPerRun = () => (RUN_ENDS_AFTER_MS / QUEUE_SPACING_MS) * PURGE_BATCH_SIZE;
/**
 * A row with this many failed resends is sent alone, so one bad url cannot hold up the rest. Joined
 * again once such a row of its host is purged in the same turn of its tier.
 */
const SOLO_AFTER_ATTEMPTS = 3;

/**
 * Purges a retraction's edge copies, which the edge caches past their own headers. Never throws: the
 * retraction is already sent. A failed purge is queued with exactly its urls for
 * `retryRetractedEdgePurges`.
 */
export async function purgeRetractedEdge(
  imageKey: string,
  urls: string[],
  by: PurgeBy,
  purge: Parameters<typeof purgeUrlsOrThrow>[1] = {}
) {
  if (!urls.length) return true;
  const unique = uniq(urls);
  try {
    await purgeUrlsOrThrow(unique, purge);
    return true;
  } catch (error) {
    noteEdgePurgeBusy(error);
    logToAxiom({
      type: 'error',
      name: `cdn-access-${by}-edge-purge-failed`,
      message: `${by} retraction sent; edge purge failed, queued for retry`,
      imageKey,
      error: safeError(error),
    });
    try {
      await dbWrite.$executeRaw`
        INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by", "nextAttemptAt")
        VALUES (${imageKey}, ${unpurgedUrls(error) ?? unique}::text[], ${by},
          now() + interval '${Prisma.raw(String(FIRST_RETRY_MINUTES))} minutes')`;
    } catch (queueError) {
      logToAxiom({
        type: 'error',
        name: `cdn-access-${by}-edge-purge-not-queued`,
        message: `${by} edge purge failed and could not be queued; left to the edge TTL`,
        imageKey,
        error: safeError(queueError),
      });
    }
    return false;
  }
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
let hostListLogged = false;

/** The hosts of `PUBLIC_BLOB_PURGE_HOSTS`, in order. A bad entry is left out and logged. */
function publicBlobPurgeHosts() {
  const entries = (env.PUBLIC_BLOB_PURGE_HOSTS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const hosts = uniq(entries.filter((entry) => HOSTNAME.test(entry)));
  const invalid = entries.filter((entry) => !HOSTNAME.test(entry));
  if (!hostListLogged && (!hosts.length || invalid.length)) {
    hostListLogged = true;
    logToAxiom({
      type: 'error',
      name: 'public-blob-purge-hosts-config',
      message: hosts.length
        ? 'PUBLIC_BLOB_PURGE_HOSTS has invalid entries; they are ignored'
        : 'PUBLIC_BLOB_PURGE_HOSTS lists no usable host',
      payload: { usable: hosts.length, invalid },
    });
  }
  return hosts;
}

const hostOf = (url: string) => /^https?:\/\/([^/?#]+)/i.exec(url)?.[1].toLowerCase() ?? '';

/** `urls` on every configured host they are not already on, grouped by host. */
function onOtherHosts(urls: string[], hosts: string[]) {
  return hosts
    .map((host) =>
      uniq(urls.map((url) => url.replace(/^(https?:\/\/)[^/?#]+/i, `$1${host}`))).filter(
        (url) => !urls.includes(url)
      )
    )
    .filter((group) => group.length);
}

/**
 * Purges a deleted public blob's urls on the hosts they name and the other configured ones. A
 * `takedown`'s own urls go out at once; the rest are queued, one row per host, for
 * `retryRetractedEdgePurges`. Never throws.
 */
export async function purgeRetractedBlobs(imageKey: string, urls: string[], by: PurgeBy) {
  if (!urls.length) return true;
  const noPath = urls.filter((url) => !filePurgePrefix(url));
  if (noPath.length)
    logToAxiom({
      type: 'error',
      name: 'public-blob-purge-no-path',
      message: 'public blob urls name no file; purging them by url',
      imageKey,
      payload: { urls: noPath },
    });
  const others = onOtherHosts(urls, publicBlobPurgeHosts());
  if (by !== 'takedown')
    return queueBlobPurges(
      imageKey,
      [...Object.values(groupBy(uniq(urls), hostOf)), ...others],
      by
    );
  const [purged] = await Promise.all([
    purgeRetractedEdge(imageKey, urls, by, { filesByPath: true, spacingMs: DIRECT_SPACING_MS }),
    queueBlobPurges(imageKey, others, by),
  ]);
  return purged;
}

/** One row per group, due now. Sent once directly when they cannot be queued. */
async function queueBlobPurges(imageKey: string, groups: string[][], by: PurgeBy) {
  if (!groups.length) return true;
  try {
    await dbWrite.$executeRaw`
      INSERT INTO "RetractedEdgePurgeRetry" ("imageKey", urls, "by")
      VALUES ${Prisma.join(
        groups.map((urls) => Prisma.sql`(${imageKey}, ${urls}::text[], ${by})`)
      )}`;
    return true;
  } catch (queueError) {
    const failedHosts: string[] = [];
    for (const urls of groups)
      await purgeUrlsOrThrow(urls, { filesByPath: true, spacingMs: DIRECT_SPACING_MS }).catch(
        (error: unknown) => {
          noteEdgePurgeBusy(error);
          failedHosts.push(hostOf(urls[0]));
        }
      );
    logToAxiom({
      type: 'error',
      name: `cdn-access-${by}-edge-purge-not-queued`,
      message: failedHosts.length
        ? `${by} edge purge could not be queued and failed when sent once`
        : `${by} edge purge could not be queued; sent once instead`,
      imageKey,
      error: safeError(queueError),
      payload: { failedHosts },
    });
    return !failedHosts.length;
  }
}

type QueuedPurge = {
  id: number;
  imageKey: string;
  urls: string[];
  by: PurgeBy;
  host: string;
  solo: boolean;
  expired: boolean;
};

const ROW_HOST = Prisma.raw(`COALESCE(lower(split_part(urls[1], '/', 3)), '')`);
const ROW_SOLO = Prisma.raw(`attempts >= ${SOLO_AFTER_ATTEMPTS}`);
/** Most urgent first. The first also takes any other `by` value. */
const ROW_TIER = Prisma.raw(
  `CASE WHEN "by" = 'hard-delete' THEN 1 WHEN "by" = 'retention' THEN 2 ELSE 0 END`
);
const TIERS = [0, 1, 2];

/**
 * Claims the rows of one send: a tier's due rows on one host, oldest first, and solo rows after all
 * others. Hosts go in their configured order, after any host not configured. Solo rows are joined
 * again on a host in `recovered`.
 */
function claimNextSend(
  tier: number,
  maxUrls: number,
  { hosts, failed, recovered }: { hosts: string[]; failed: string[]; recovered: string[] }
) {
  return dbWrite.$queryRaw<QueuedPurge[]>`
    WITH due AS MATERIALIZED (
      SELECT id, "createdAt", cardinality(urls) AS n, ${ROW_HOST} AS host, ${ROW_SOLO} AS solo
      FROM "RetractedEdgePurgeRetry"
      WHERE "nextAttemptAt" <= now() AND ${ROW_TIER} = ${tier}::int
    ),
    head AS (
      SELECT host, solo FROM due
      WHERE NOT (host = ANY(${failed}::text[]))
      ORDER BY solo, array_position(${hosts}::text[], host) NULLS FIRST, host, "createdAt", id
      LIMIT 1
    ),
    picked AS (
      SELECT due.* FROM due JOIN head USING (host, solo)
      ORDER BY "createdAt", id
      LIMIT ${MAX_URLS_PER_SEND}
    ),
    locked AS (
      SELECT r.id, picked."createdAt", picked.n, picked.solo AND NOT (picked.host = ANY(${recovered}::text[])) AS alone
      FROM "RetractedEdgePurgeRetry" r JOIN picked ON picked.id = r.id
      WHERE r."nextAttemptAt" <= now()
      FOR UPDATE OF r SKIP LOCKED
    ),
    sized AS (
      SELECT id, alone, sum(n) OVER w AS total, row_number() OVER w AS rn
      FROM locked WINDOW w AS (ORDER BY "createdAt", id)
    )
    UPDATE "RetractedEdgePurgeRetry"
    SET "nextAttemptAt" = now() + interval '${Prisma.raw(String(CLAIM_MINUTES))} minutes'
    WHERE id IN (
      SELECT id FROM sized
      -- The first row always goes, so one larger than the cap is not stuck.
      WHERE rn = 1 OR (total <= ${maxUrls} AND NOT alone)
    )
    RETURNING id, "imageKey", urls, "by", ${ROW_HOST} AS host, ${ROW_SOLO} AS solo,
      attempts + 1 >= ${Prisma.raw(String(MIN_ATTEMPTS_TO_GIVE_UP))}
        AND "createdAt" <= now() - interval '${Prisma.raw(
          String(RETRY_FOR_HOURS)
        )} hours' AS expired
  `;
}

/**
 * Keeps a failed row with what is still unpurged, or gives it up. True when it was given up. Not
 * `charged` costs no attempt: a failure that says nothing about the row itself.
 */
async function recordFailedResend(row: QueuedPurge, unpurged: string[], charged: boolean) {
  if (!charged) {
    await dbWrite.$executeRaw`
      UPDATE "RetractedEdgePurgeRetry"
      SET urls = ${unpurged}::text[],
        "nextAttemptAt" = now() + interval '${Prisma.raw(String(FIRST_RETRY_MINUTES))} minutes'
      WHERE id = ${row.id}`;
    return false;
  }
  if (row.expired) {
    logToAxiom({
      type: 'error',
      name: `cdn-access-${row.by}-edge-purge-gave-up`,
      message: `${row.by} edge purge still failing after ${RETRY_FOR_HOURS}h; gave up`,
      imageKey: row.imageKey,
      payload: { host: row.host },
    });
    await dbWrite.$executeRaw`DELETE FROM "RetractedEdgePurgeRetry" WHERE id = ${row.id}`;
    return true;
  }
  await dbWrite.$executeRaw`
    UPDATE "RetractedEdgePurgeRetry"
    SET attempts = attempts + 1, urls = ${unpurged}::text[],
      "nextAttemptAt" = now() + make_interval(
        mins => LEAST(${Prisma.raw(String(MAX_BACKOFF_MINUTES))},
          power(2, LEAST(attempts + 1, 6)))::int)
    WHERE id = ${row.id}`;
  return false;
}

/**
 * Logged while anything waits, with the count and the oldest age. An error once a row outlives the
 * retry window, as one that only meets 429s is never given up.
 */
async function logBacklog() {
  const [backlog] = await dbWrite.$queryRaw<{ waiting: number; oldestMinutes: number }[]>`
    SELECT count(*)::int AS waiting,
      COALESCE(floor(extract(epoch FROM now() - min("createdAt")) / 60), 0)::int AS "oldestMinutes"
    FROM "RetractedEdgePurgeRetry"`;
  if (backlog.waiting)
    logToAxiom({
      type: backlog.oldestMinutes >= RETRY_FOR_HOURS * 60 ? 'error' : 'info',
      name: 'cdn-access-edge-purge-backlog',
      message: 'edge purges waiting in the queue',
      payload: backlog,
    });
  return backlog;
}

let capLogged = false;
function logCapAbovePace() {
  const setting = env.EDGE_PURGE_QUEUE_MAX_URLS_PER_RUN;
  if (capLogged || setting <= maxUrlsPerRun()) return;
  capLogged = true;
  logToAxiom({
    type: 'warning',
    name: 'edge-purge-queue-cap-config',
    message: 'EDGE_PURGE_QUEUE_MAX_URLS_PER_RUN is above what a run can send',
    payload: { setting, max: maxUrlsPerRun() },
  });
}

/**
 * Sends queued edge purges, about `maxUrls` urls a run, joining rows of one host. Tiers go in order,
 * and each later one keeps about a fifth of the run's urls, requests and time. A failure ends that host's
 * turn for the run, or this turn of its tier for a solo row. A 429 ends the run, and one
 * noted in this process since `busySince` (the start of the caller's run) means nothing is sent at all.
 */
export async function retryRetractedEdgePurges({
  maxUrls = env.EDGE_PURGE_QUEUE_MAX_URLS_PER_RUN,
  busySince = Infinity,
} = {}) {
  logCapAbovePace();
  const now = Date.now();
  const stopAt = Math.max(Math.min(busySince, now) + RUN_ENDS_AFTER_MS, now + MIN_RUN_MS);
  const maxRequests = Math.floor((stopAt - now) / QUEUE_SPACING_MS);
  const hosts = publicBlobPurgeHosts();
  const failedHosts: string[] = [];
  const totals = { purged: 0, failed: 0, gaveUp: 0, busy: lastBusyAt >= busySince };
  const fifth = (total: number) => Math.ceil((total - 1) / 5);
  const left = { urls: maxUrls, requests: maxRequests };
  // A second pass gives what the later tiers left unused back to the earlier ones.
  const turns = [
    ...TIERS.map((tier) => ({ tier, later: TIERS.length - 1 - tier })),
    ...TIERS.map((tier) => ({ tier, later: 0 })),
  ];
  for (const { tier, later } of turns) {
    // What a row sent alone says of its host holds for this turn of its tier only.
    const stopped: string[] = [];
    const recovered: string[] = [];
    const keep = { urls: fifth(maxUrls) * later, requests: fifth(maxRequests) * later };
    const turnEndsAt = stopAt - ((stopAt - now) / 5) * later;
    while (
      !totals.busy &&
      left.urls > keep.urls &&
      left.requests > keep.requests &&
      Date.now() < turnEndsAt
    ) {
      const room = Math.min(
        left.urls - keep.urls,
        (left.requests - keep.requests) * PURGE_BATCH_SIZE,
        MAX_URLS_PER_SEND,
        // Fewer requests a send near the end, so one that times out ends soon after the turn.
        Math.ceil((turnEndsAt - Date.now()) / PURGE_TIMEOUT_MS) * PURGE_BATCH_SIZE
      );
      const rows = await claimNextSend(tier, room, {
        hosts,
        failed: [...failedHosts, ...stopped],
        recovered,
      });
      if (!rows.length) break;
      const count = Math.max(rows.flatMap((row) => row.urls).length, 1);
      left.urls -= count;
      left.requests -= Math.ceil(count / PURGE_BATCH_SIZE);
      const sent = await resend(rows);
      totals.purged += sent.purged;
      totals.failed += sent.failed;
      totals.gaveUp += sent.gaveUp;
      totals.busy = sent.busy;
      const [{ host, solo }] = rows;
      if (sent.failed || sent.gaveUp) (solo ? stopped : failedHosts).push(host);
      else if (solo) recovered.push(host);
    }
  }
  return { ...totals, ...(await logBacklog()) };
}

/** One send for all of `rows`. Each keeps only what the send left unpurged. */
async function resend(rows: QueuedPurge[]) {
  const urls = uniq(rows.flatMap((row) => row.urls));
  const result = { purged: 0, failed: 0, gaveUp: 0, busy: false };
  let unpurged = new Set<string>();
  try {
    await purgeUrlsOrThrow(urls, { filesByPath: true, spacingMs: QUEUE_SPACING_MS });
  } catch (error) {
    result.busy = noteEdgePurgeBusy(error);
    unpurged = new Set(unpurgedUrls(error) ?? urls);
  }
  // A 429, or a joined send of rows due to go alone, where any of them may be the refused one.
  const charged = !result.busy && !(rows[0].solo && rows.length > 1);
  const done: number[] = [];
  for (const row of rows) {
    const still = row.urls.filter((url) => unpurged.has(url));
    if (!still.length) done.push(row.id);
    else if (await recordFailedResend(row, still, charged)) result.gaveUp++;
    else result.failed++;
  }
  if (done.length)
    await dbWrite.$executeRaw`
      DELETE FROM "RetractedEdgePurgeRetry" WHERE id = ANY(${done}::int[])`;
  result.purged = done.length;
  return result;
}
