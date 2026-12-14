import { Prisma } from '@prisma/client';
import { uniq } from 'lodash-es';
import { env } from '~/env/server';
import { purgeUrlsOrThrow, unpurgedUrls } from '~/server/cloudflare/client';
import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';

type PurgeBy = 'takedown' | 'hard-delete' | 'image-delete';

/** How long a failed purge is retried before it is dropped. */
const RETRY_FOR_HOURS = 48;
const MAX_BACKOFF_MINUTES = 60;
/** A queued purge waits this long first, so it is not resent into the window that just refused it. */
const FIRST_RETRY_MINUTES = 2;
const CLAIM_MINUTES = 5;

/**
 * Purges a retraction's edge copies, which the edge caches past their own headers. Never throws: the
 * retraction is already sent. A failed purge is queued with exactly its urls for
 * `retryRetractedEdgePurges`.
 */
export async function purgeRetractedEdge(imageKey: string, urls: string[], by: PurgeBy) {
  if (!urls.length) return true;
  const unique = uniq(urls);
  try {
    await purgeUrlsOrThrow(unique);
    return true;
  } catch (error) {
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

/**
 * Resends queued edge purges, at most `limit` a run, one at a time, and none after any failure, so the
 * retry never adds to a rate limit. Rows are claimed for
 * `CLAIM_MINUTES` first, so an overlapping run sends none of them again. A failure backs off; a row
 * past `RETRY_FOR_HOURS` is dropped with one error log, but only after at least one resend: a row
 * queued while the job was off gets a real attempt before it can be given up.
 */
export async function retryRetractedEdgePurges({
  limit = env.CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN,
} = {}) {
  const due = await dbWrite.$queryRaw<
    { id: number; imageKey: string; urls: string[]; by: PurgeBy; expired: boolean }[]
  >`
    UPDATE "RetractedEdgePurgeRetry"
    SET "nextAttemptAt" = now() + interval '${Prisma.raw(String(CLAIM_MINUTES))} minutes'
    WHERE id IN (
      SELECT id FROM "RetractedEdgePurgeRetry"
      WHERE "nextAttemptAt" <= now()
      ORDER BY "nextAttemptAt", id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, "imageKey", urls, "by",
      attempts >= 1
        AND "createdAt" <= now() - interval '${Prisma.raw(
          String(RETRY_FOR_HOURS)
        )} hours' AS expired
  `;
  const totals = { due: due.length, purged: 0, failed: 0, held: 0, gaveUp: 0 };
  let stopped = false;
  for (const row of due.sort((a, b) => a.id - b.id)) {
    if (row.expired) {
      logToAxiom({
        type: 'error',
        name: `cdn-access-${row.by}-edge-purge-gave-up`,
        message: `${row.by} edge purge still failing after ${RETRY_FOR_HOURS}h; left to the edge TTL`,
        imageKey: row.imageKey,
      });
      await dbWrite.$executeRaw`DELETE FROM "RetractedEdgePurgeRetry" WHERE id = ${row.id}`;
      totals.gaveUp++;
      continue;
    }
    // Left claimed: the next try waits out the claim, after the CDN has had time to recover.
    if (stopped) {
      totals.held++;
      continue;
    }
    try {
      await purgeUrlsOrThrow(row.urls);
      await dbWrite.$executeRaw`DELETE FROM "RetractedEdgePurgeRetry" WHERE id = ${row.id}`;
      totals.purged++;
    } catch (error) {
      stopped = true;
      totals.failed++;
      // Narrowed to what is still unpurged; never widened.
      const urls = unpurgedUrls(error)?.filter((url) => row.urls.includes(url)) ?? row.urls;
      await dbWrite.$executeRaw`
        UPDATE "RetractedEdgePurgeRetry"
        SET attempts = attempts + 1, urls = ${urls}::text[],
          "nextAttemptAt" = now() + make_interval(
            mins => LEAST(${Prisma.raw(String(MAX_BACKOFF_MINUTES))},
              power(2, LEAST(attempts + 1, 6)))::int)
        WHERE id = ${row.id}`;
    }
  }
  return totals;
}
