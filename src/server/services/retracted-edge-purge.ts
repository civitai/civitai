import { Prisma } from '@prisma/client';
import { groupBy, uniq } from 'lodash-es';
import { env } from '~/env/server';
import {
  CloudflarePurgeBusyError,
  filePurgePrefix,
  PURGE_BATCH_SIZE,
  purgeUrlsOrThrow,
  unpurgedUrls,
} from '~/server/cloudflare/client';
import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';

/**
 * What a purge belongs to. `deleted-takedown` is a takedown of an image already deleted, as
 * `syncCdnAccess` tells the two apart. Stored in the queue, so an older version must cope with it.
 */
export type PurgeBy = 'takedown' | 'deleted-takedown' | 'hard-delete' | 'image-delete';

/** A queued purge is dropped only past this age and after this many failed resends. */
const RETRY_FOR_HOURS = 48;
const MIN_ATTEMPTS_TO_GIVE_UP = 5;
const MAX_BACKOFF_MINUTES = 60;
/** A queued purge waits this long first, so it is not resent into the window that just refused it. */
const FIRST_RETRY_MINUTES = 2;
const CLAIM_MINUTES = 5;

let lastBusyAt = 0;

/** Whether any part of a purge failure was a 429. Remembered, so the queue holds off in the same run. */
export function noteEdgePurgeBusy(error: unknown) {
  const parts = (error as { errors?: unknown[] } | null)?.errors ?? [];
  const busy =
    error instanceof CloudflarePurgeBusyError ||
    parts.some((part) => (part as { statusCode?: unknown } | null)?.statusCode === 429);
  if (busy) lastBusyAt = Date.now();
  return busy;
}

/** Joined into one send, which goes out in requests of `PURGE_BATCH_SIZE`. */
const MAX_URLS_PER_SEND = 500;
/** Paced at one path request every two seconds, so about 40 seconds of a run. */
const MAX_REQUESTS_PER_RUN = 20;
/** From this many failed resends a row is sent alone, so one bad url cannot hold up the rest. */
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
  { filesByPath = false } = {}
) {
  if (!urls.length) return true;
  const unique = uniq(urls);
  try {
    await purgeUrlsOrThrow(unique, { filesByPath });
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
 * Purges a deleted public blob's urls by path, on the hosts they name and on the other configured
 * ones. A takedown's own urls go out at once; everything else is queued, one row per host, and sent
 * by `retryRetractedEdgePurges`. Never throws.
 */
export async function purgeRetractedBlobs(imageKey: string, urls: string[], by: PurgeBy) {
  if (!urls.length) return true;
  const noPath = urls.filter((url) => !filePurgePrefix(url));
  if (noPath.length)
    logToAxiom({
      type: 'error',
      name: 'public-blob-purge-no-path',
      message: 'public blob urls that do not name one complete file; purged by exact url',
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
    purgeRetractedEdge(imageKey, urls, by, { filesByPath: true }),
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
      await purgeUrlsOrThrow(urls, { filesByPath: true }).catch((error: unknown) => {
        noteEdgePurgeBusy(error);
        failedHosts.push(hostOf(urls[0]));
      });
    logToAxiom({
      type: 'error',
      name: `cdn-access-${by}-edge-purge-not-queued`,
      message: failedHosts.length
        ? `${by} edge purge could not be queued and failed when sent once; left to the edge TTL`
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
  expired: boolean;
};

const ROW_HOST = Prisma.raw(`lower(split_part(urls[1], '/', 3))`);
const ROW_SOLO = Prisma.raw(`attempts >= ${SOLO_AFTER_ATTEMPTS}`);

/** Most urgent first. A group not listed here (written by a newer version) goes with the last. */
const PURGE_TIERS: PurgeBy[][] = [
  ['takedown'],
  ['hard-delete'],
  ['deleted-takedown', 'image-delete'],
];
const ROW_TIER = Prisma.raw(
  `CASE ${PURGE_TIERS.slice(0, -1)
    .map((tier, i) => `WHEN "by" IN (${tier.map((by) => `'${by}'`).join(', ')}) THEN ${i}`)
    .join(' ')} ELSE ${PURGE_TIERS.length - 1} END`
);

/**
 * Claims the rows of one send: a tier's due rows on one host, oldest first. Hosts go in their
 * configured order, after any host not configured.
 */
function claimNextRequest(tier: number, maxUrls: number, hosts: string[], skipHosts: string[]) {
  return dbWrite.$queryRaw<QueuedPurge[]>`
    WITH head AS (
      SELECT ${ROW_HOST} AS host, ${ROW_SOLO} AS solo
      FROM "RetractedEdgePurgeRetry"
      WHERE "nextAttemptAt" <= now() AND ${ROW_TIER} = ${tier}::int
        AND NOT (${ROW_HOST} = ANY(${skipHosts}::text[]))
      ORDER BY array_position(${hosts}::text[], ${ROW_HOST}) NULLS FIRST, 1, 2, "createdAt", id
      LIMIT 1
    ),
    locked AS (
      SELECT id, "createdAt", cardinality(urls) AS n
      FROM "RetractedEdgePurgeRetry"
      WHERE "nextAttemptAt" <= now() AND ${ROW_TIER} = ${tier}::int
        AND (${ROW_HOST}, ${ROW_SOLO}) = (SELECT host, solo FROM head)
      ORDER BY "createdAt", id
      LIMIT ${MAX_URLS_PER_SEND}
      FOR UPDATE SKIP LOCKED
    ),
    sized AS (
      SELECT id, sum(n) OVER w AS total, row_number() OVER w AS rn
      FROM locked WINDOW w AS (ORDER BY "createdAt", id)
    )
    UPDATE "RetractedEdgePurgeRetry"
    SET "nextAttemptAt" = now() + interval '${Prisma.raw(String(CLAIM_MINUTES))} minutes'
    WHERE id IN (
      SELECT id FROM sized
      -- The first row always goes, so one larger than the cap is not stuck.
      WHERE rn = 1 OR (total <= ${maxUrls} AND NOT (SELECT solo FROM head))
    )
    RETURNING id, "imageKey", urls, "by", ${ROW_HOST} AS host,
      attempts + 1 >= ${Prisma.raw(String(MIN_ATTEMPTS_TO_GIVE_UP))}
        AND "createdAt" <= now() - interval '${Prisma.raw(
          String(RETRY_FOR_HOURS)
        )} hours' AS expired
  `;
}

/**
 * Keeps a failed row with what is still unpurged, or gives it up. True when it was given up. A 429
 * says nothing about the row, so it costs no attempt.
 */
async function recordFailedResend(row: QueuedPurge, unpurged: string[], busy: boolean) {
  if (busy) {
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
      message: `${row.by} edge purge still failing after ${RETRY_FOR_HOURS}h; left to the edge TTL`,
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
 * Logged while anything waits: a growing count or age means the queue is falling behind. An error once
 * a row outlives the retry window, as one that only meets 429s is never given up.
 */
async function logBacklog() {
  const [backlog] = await dbWrite.$queryRaw<
    { waiting: number; oldestMinutes: number; overdue: number }[]
  >`
    SELECT count(*)::int AS waiting,
      COALESCE(floor(extract(epoch FROM now() - min("createdAt")) / 60), 0)::int AS "oldestMinutes",
      (count(*) FILTER (
        WHERE "createdAt" <= now() - interval '${Prisma.raw(String(RETRY_FOR_HOURS))} hours'
      ))::int AS overdue
    FROM "RetractedEdgePurgeRetry"`;
  if (backlog.waiting)
    logToAxiom({
      type: backlog.overdue ? 'error' : 'info',
      name: 'cdn-access-edge-purge-backlog',
      message: 'edge purges waiting in the queue',
      payload: backlog,
    });
  return backlog;
}

/**
 * Sends queued edge purges, at most `maxUrls` urls a run, joining rows of one host.
 * Tiers go in order, and each later one keeps about a fifth of the run, so none can hold up another.
 * A failure ends that host's turn for the run. A 429 ends the run, and one since `busySince` (the
 * start of the caller's run) means nothing is sent at all.
 */
export async function retryRetractedEdgePurges({
  maxUrls = env.EDGE_PURGE_QUEUE_MAX_URLS_PER_RUN,
  busySince = Infinity,
} = {}) {
  const hosts = publicBlobPurgeHosts();
  const totals = { purged: 0, failed: 0, gaveUp: 0, busy: lastBusyAt >= busySince };
  const failedHosts: string[] = [];
  const share = Math.ceil((maxUrls - 1) / 5);
  const tiers = PURGE_TIERS.map((_, tier) => tier);
  // A second pass gives what the later tiers left unused back to the earlier ones.
  const turns = [
    ...tiers.map((tier) => ({ tier, keep: share * (tiers.length - 1 - tier) })),
    ...tiers.map((tier) => ({ tier, keep: 0 })),
  ];
  let left = maxUrls;
  let requests = 0;
  for (const { tier, keep } of turns) {
    while (!totals.busy && left > keep && requests < MAX_REQUESTS_PER_RUN) {
      const room = Math.min(left - keep, MAX_URLS_PER_SEND);
      const rows = await claimNextRequest(tier, room, hosts, failedHosts);
      if (!rows.length) break;
      const count = Math.max(rows.flatMap((row) => row.urls).length, 1);
      requests += Math.ceil(count / PURGE_BATCH_SIZE);
      left -= count;
      const sent = await resend(rows);
      totals.purged += sent.purged;
      totals.failed += sent.failed;
      totals.gaveUp += sent.gaveUp;
      totals.busy = sent.busy;
      if (sent.failed || sent.gaveUp) failedHosts.push(rows[0].host);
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
    await purgeUrlsOrThrow(urls, { filesByPath: true, paced: true });
  } catch (error) {
    result.busy = noteEdgePurgeBusy(error);
    unpurged = new Set(unpurgedUrls(error) ?? urls);
  }
  const done: number[] = [];
  for (const row of rows) {
    const still = row.urls.filter((url) => unpurged.has(url));
    if (!still.length) done.push(row.id);
    else if (await recordFailedResend(row, still, result.busy)) result.gaveUp++;
    else result.failed++;
  }
  if (done.length)
    await dbWrite.$executeRaw`
      DELETE FROM "RetractedEdgePurgeRetry" WHERE id = ANY(${done}::int[])`;
  result.purged = done.length;
  return result;
}
