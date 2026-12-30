import { SEARCH_UPLOAD_CAPACITY_MESSAGE } from '~/shared/constants/site-usage-limits';
import { usageLimits } from '~/shared/constants/usage-limits';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import type { DB } from '@civitai/db-schema/kysely';
import { TRPCError } from '@trpc/server';
import { createHash, randomUUID } from 'crypto';
import { type Insertable, sql } from 'kysely';
import type { NextApiRequest } from 'next';
import { dbRead } from '~/server/db/client';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import type { SearchUploadSource } from '~/server/schema/semantic-image-search.schema';
import { logToAxiom } from '~/server/logging/client';
import { countSearchUpload } from '~/server/metrics/semantic-search.metrics';
import { delIfValue } from '~/server/redis/atomic';
import { withCommandDeadline } from '~/server/redis/command-deadline';
import {
  redis,
  REDIS_KEYS,
  REDIS_SYS_KEYS,
  sysRedis,
  type RedisKeyTemplateCache,
} from '~/server/redis/client';
import { notifyModAlert } from '~/server/common/mod-alert';
import {
  findBlockedImageMatch,
  type BlockedImageMatch,
} from '~/server/services/blocked-image-hash';
import { uploadedSourceBlobId } from '~/server/services/blocks/block-generation-source.service';
import { readBlobState } from '~/server/services/orchestrator/blobRatings';
import {
  computePerceptualHash,
  submitSearchUploadScan,
} from '~/server/services/orchestrator/orchestrator.service';
import { getWorkflow } from '~/server/services/orchestrator/workflows';
import {
  readSearchUploadScan,
  searchUploadVerdict,
  type SearchUploadDecision,
  type SearchUploadRefusal,
  type SearchUploadScan,
  type SearchUploadVerdict,
} from '~/server/services/search-upload-gate';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import { rateLimitMetaFor, throwRateLimited } from '~/server/utils/rate-limit-error';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import type { SessionUser } from '~/types/session';

/** The only thing a refused upload's owner is told. */
export const SEARCH_UPLOAD_REFUSED_MESSAGE = "This image can't be used for search.";
/** The scan itself failed, so nothing was decided about the image: a new upload may pass. */
export const SEARCH_UPLOAD_SCAN_FAILED_MESSAGE = "We couldn't check this image. Please try again.";
export const SEARCH_UPLOAD_BUSY_MESSAGE =
  'Your last image is still being checked. Try again shortly.';
export { SEARCH_UPLOAD_CAPACITY_MESSAGE };

/**
 * An upload can be searched from this long after it was prepared. Only our record expires then: the
 * blob's retention is the orchestrator's, not set here.
 */
export const SEARCH_UPLOAD_TTL_MS = 60 * 60 * 1000;
/** A scan with no answer by now is refused, never left pending. */
export const SEARCH_UPLOAD_SCAN_TIMEOUT_MS = 10 * 60 * 1000;
/** Each viewer's daily uploads and search pages, by action. */
export const SEARCH_UPLOAD_USER_DAILY_LIMITS = {
  prepare: usageLimits('search.image-uploads-user-daily'),
  search: usageLimits('search.image-searches-user-daily'),
} as const;
// Every viewer draws from one bucket: the rate-limit engine keys a bucket by user id.
const GLOBAL_BUCKET_USER = { id: 0 } as SessionUser;

type KeptSearchUploadSource =
  | Exclude<SearchUploadSource, { kind: 'none' }>
  | { kind: 'none'; id: number };

/** What is kept of an upload: ids only, never the blob's URL. */
export type SearchUploadRecord = {
  userId: number;
  blobId: string;
  workflowId: string;
  createdAt: number;
  /** The site item the moderator started from, or for none, the uploader. */
  source: KeptSearchUploadSource;
  /** A hash of the URL that was scanned: the search must embed that same URL. */
  urlHash: string;
  /** The scanned URL's host and its query parameter names, sorted: a re-upload must match both. */
  urlShape?: string;
  /** The scan once it ended, so later pages do not read the workflow again. */
  scan?: Exclude<SearchUploadScan, { state: 'pending' }>;
  /** The blob's verdict once rated, so a later page's failed read cannot undo a pass. */
  blobBlockedReason?: string | null;
  /** The blob's verdict first came in after the timeout. */
  blobLate?: boolean;
  /** The image matched nothing on the blocklist, so a later page's failed read cannot undo a pass. */
  matchCleared?: boolean;
};

/** The image was never judged, so the uploader may try again. */
const checkFailed = (reason: SearchUploadRefusal | null) =>
  reason === 'scan-failed' || reason === 'match-unchecked';

const hashUrl = (url: string) => createHash('sha256').update(url).digest('hex');
// Matches host and parameter names only: values vary per signing, but a new or foreign parameter or
// host could serve different bytes. Safe while a blob URL carries only signature and expiry params.
const urlShape = (url: string) => {
  const parsed = new URL(url);
  return JSON.stringify([parsed.host, [...parsed.searchParams.keys()].sort()]);
};

const recordKey = (uploadId: string) =>
  `${REDIS_KEYS.CACHES.SEARCH_UPLOAD}:${uploadId}` as RedisKeyTemplateCache;
// Set apart from the record, and only once, so no save of an older copy of the record undoes it.
const refusedKey = (uploadId: string) =>
  `${REDIS_KEYS.CACHES.SEARCH_UPLOAD}:${uploadId}:refused` as RedisKeyTemplateCache;
// Held while one decide() keeps a no-source alert; it expires, so a process lost mid-alert is retried.
const alertClaimKey = (uploadId: string) =>
  `${REDIS_KEYS.CACHES.SEARCH_UPLOAD}:${uploadId}:alerting` as RedisKeyTemplateCache;
const ALERT_CLAIM_SECONDS = 60;
// One key per re-signed url, apart from the record so a concurrent save of the record cannot drop it.
const urlKey = (uploadId: string, urlHash: string) =>
  `${REDIS_KEYS.CACHES.SEARCH_UPLOAD}:${uploadId}:url:${urlHash}` as RedisKeyTemplateCache;
const refKey = (userId: number, blobId: string, source: KeptSearchUploadSource) =>
  `${REDIS_KEYS.CACHES.SEARCH_UPLOAD_REF}:${userId}:${blobId}:${source.kind}:${source.id}` as RedisKeyTemplateCache;
const pendingKey = (userId: number) =>
  `${REDIS_KEYS.CACHES.SEARCH_UPLOAD_PENDING}:${userId}` as RedisKeyTemplateCache;

const secondsLeft = (createdAt: number) =>
  Math.max(1, Math.ceil((createdAt + SEARCH_UPLOAD_TTL_MS - Date.now()) / 1000));

/**
 * Takes one of the day's site-wide upload slots. The imageSearchUpload scope is fail-closed, so an
 * unreadable store refuses: this cap is what bounds scan and embed spend.
 */
export async function claimSearchUploadSlot(req: NextApiRequest) {
  await claimSearchUploadGlobal(req, 'prepare');
}

/** Takes one of the day's site-wide upload search pages, on the same terms as an upload slot. */
export async function claimSearchUploadSearchSlot(req: NextApiRequest) {
  await claimSearchUploadGlobal(req, 'search');
}

const GLOBAL_BUCKETS = {
  prepare: {
    keyName: 'imageSearchUpload:global',
    rules: usageLimits('search.image-uploads-site-daily'),
  },
  // Each search page is an embed and a vector query.
  search: {
    keyName: 'imageSearchUpload:global-search',
    rules: usageLimits('search.image-searches-site-daily'),
  },
} as const;

async function claimSearchUploadGlobal(req: NextApiRequest, action: keyof typeof GLOBAL_BUCKETS) {
  const { keyName, rules } = GLOBAL_BUCKETS[action];
  const record = await claimRateLimitAttempt({
    rules,
    keyName,
    scope: `imageSearchUpload.${action}`,
    user: GLOBAL_BUCKET_USER,
    req,
  });
  await record();
}

export const SEARCH_UPLOAD_SOURCE_MESSAGE = 'Search needs the site item you started from.';

/** Whether the item exists: a case is checked by its reference's format, as it lives in another app. */
async function sourceExists(source: SearchUploadSource) {
  const select = { id: true } as const;
  switch (source.kind) {
    case 'image':
      return !!(await dbRead.image.findUnique({ where: { id: source.id }, select }));
    case 'post':
      return !!(await dbRead.post.findUnique({ where: { id: source.id }, select }));
    case 'modelVersion':
      return !!(await dbRead.modelVersion.findUnique({ where: { id: source.id }, select }));
    case 'case':
    case 'none':
      return true;
  }
}

/**
 * One of the viewer's daily uploads or search pages. Unlike the router's limits this counts
 * moderators, who are the feature's users; the scope is fail-closed, so an unreadable store refuses.
 */
export async function claimSearchUploadUserDay({
  userId,
  action,
  req,
}: {
  userId: number;
  action: keyof typeof SEARCH_UPLOAD_USER_DAILY_LIMITS;
  req: NextApiRequest;
}) {
  const record = await claimRateLimitAttempt({
    rules: SEARCH_UPLOAD_USER_DAILY_LIMITS[action],
    keyName: `imageSearchUpload:user-${action}`,
    scope: `imageSearchUpload.${action}`,
    // Only the id: the moderator exemption must not apply here.
    user: { id: userId } as SessionUser,
    req,
  });
  await record();
}

const searchingKey = (userId: number) =>
  `${REDIS_KEYS.CACHES.SEARCH_UPLOAD_SEARCHING}:${userId}` as RedisKeyTemplateCache;
const SEARCHING_HOLD_SECONDS = 60;

/** As long as the fail-closed caps wait: a slow store must refuse soon, not hold the request. */
export const SEARCH_UPLOAD_STORE_DEADLINE_MS = 2000;
/** Shorter, as it only adds to an answer already decided; the release itself runs on. */
const HOLD_RELEASE_DEADLINE_MS = 500;

/** The command's reply, or a refusal once the store fails or stays silent past the deadline. */
async function storeReplyOrRefuse<T>(command: Promise<T>) {
  try {
    return await withCommandDeadline(command, SEARCH_UPLOAD_STORE_DEADLINE_MS);
  } catch (cause) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'This is temporarily unavailable. Please try again in a moment.',
      cause,
    });
  }
}

/** Takes a viewer's hold: false when another request has it. */
async function takeHold(key: RedisKeyTemplateCache, token: string, seconds: number) {
  try {
    return (await storeReplyOrRefuse(redis.set(key, token, { NX: true, EX: seconds }))) === 'OK';
  } catch (error) {
    // The late SET may still land, and would lock the viewer out until it expires.
    void releaseHold(key, token);
    throw error;
  }
}

/** Never throws, and never outlasts the deadline: the caller's own result or refusal stands. */
async function releaseHold(key: RedisKeyTemplateCache, token: string) {
  try {
    // Only while this request still owns it: one that outlived its hold must not free the next's.
    await withCommandDeadline(delIfValue(redis, key, token), HOLD_RELEASE_DEADLINE_MS);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'search-upload-hold-release',
      message: error instanceof Error ? error.message : String(error),
      key,
    });
  }
}

/** Runs one of the viewer's upload searches at a time: the second is refused while the first runs. */
export async function withSearchUploadSearch<T>(userId: number, run: () => Promise<T>) {
  const token = randomUUID();
  if (!(await takeHold(searchingKey(userId), token, SEARCHING_HOLD_SECONDS)))
    throwRateLimited(rateLimitMetaFor(SEARCHING_HOLD_SECONDS), 'A search is already running.');
  try {
    return await run();
  } finally {
    await releaseHold(searchingKey(userId), token);
  }
}

/**
 * Scans the uploaded consumer blob with the imageScanning step. Nothing is written to the database:
 * the upload is a cache record for an hour; the blob's retention is the orchestrator's. Returns at once;
 * the client polls {@link getSearchUploadStatus}.
 */
export async function prepareSearchUpload({
  userId,
  url,
  source,
  req,
}: {
  userId: number;
  url: string;
  source: SearchUploadSource | undefined;
  req: NextApiRequest;
}) {
  if (!source || !(await sourceExists(source)))
    throw new TRPCError({ code: 'BAD_REQUEST', message: SEARCH_UPLOAD_SOURCE_MESSAGE });
  const blobId = uploadedSourceBlobId(url);
  if (!blobId)
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'That is not an uploaded image.' });

  const kept: KeptSearchUploadSource =
    source.kind === 'none'
      ? { kind: 'none', id: userId }
      : ({ kind: source.kind, id: source.id } as KeptSearchUploadSource);
  const existing = await storeReplyOrRefuse(redis.packed.get<string>(refKey(userId, blobId, kept)));
  const [reused, reusedRefusal] = existing
    ? await Promise.all([
        redis.packed.get<SearchUploadRecord>(recordKey(existing)),
        redis.packed.get<SearchUploadRefusal>(refusedKey(existing)),
      ])
    : [null, null];
  // A record written before urlShape was kept is never reused, nor one whose check failed: the
  // uploader was told to try again.
  if (existing && reused && reused.urlShape === urlShape(url) && !checkFailed(reusedRefusal)) {
    const urlHash = hashUrl(url);
    if (urlHash !== reused.urlHash)
      await redis.set(urlKey(existing, urlHash), '1', { EX: secondsLeft(reused.createdAt) });
    return { uploadId: existing };
  }
  const uploadId = randomUUID();
  // The scan timeout runs from before the submit, so a slow submit cannot stretch it.
  const createdAt = Date.now();
  // Taken atomically before the slot and the scan, so two uploads at once cannot both pass.
  const pendingSeconds = Math.ceil(SEARCH_UPLOAD_SCAN_TIMEOUT_MS / 1000);
  if (!(await takeHold(pendingKey(userId), uploadId, pendingSeconds)))
    throwRateLimited(rateLimitMetaFor(pendingSeconds), SEARCH_UPLOAD_BUSY_MESSAGE);

  let workflowId: string | undefined;
  try {
    await claimSearchUploadUserDay({ userId, action: 'prepare', req });
    await claimSearchUploadSlot(req);
    workflowId = await submitSearchUploadScan({ blobUrl: url });
  } finally {
    if (!workflowId) await releaseHold(pendingKey(userId), uploadId);
  }
  if (!workflowId)
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: SEARCH_UPLOAD_CAPACITY_MESSAGE });

  const record: SearchUploadRecord = {
    userId,
    blobId,
    workflowId,
    createdAt,
    source: kept,
    urlHash: hashUrl(url),
    urlShape: urlShape(url),
  };
  const ttl = secondsLeft(record.createdAt);
  // Settled together, so neither store failing drops the other: the sweep alerts an upload whose
  // record is gone, and the uploader's poll decides one the sweep never got.
  const written = await Promise.allSettled([
    kept.kind === 'none' ? enqueueNoSourceSweep({ uploadId, ...record }) : undefined,
    redis.packed.set(recordKey(uploadId), record, { EX: ttl }),
    redis.packed.set(refKey(userId, blobId, kept), uploadId, { EX: ttl }),
  ]);
  const failed = written.find((result) => result.status === 'rejected');
  if (failed) {
    logToAxiom({
      type: 'error',
      name: 'search-upload-prepare-write-failed',
      message: failed.reason instanceof Error ? failed.reason.message : String(failed.reason),
      userId,
      workflowId,
      payload: { written: written.map((result) => result.status) },
    });
    throw failed.reason;
  }
  countSearchUpload('prepared');
  return { uploadId };
}

async function ownedUpload(userId: number, uploadId: string) {
  const record = await redis.packed.get<SearchUploadRecord>(recordKey(uploadId));
  if (!record || record.userId !== userId || Date.now() - record.createdAt > SEARCH_UPLOAD_TTL_MS)
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Upload not found. Upload the image again.',
    });
  return record;
}

const saveRecord = (uploadId: string, record: SearchUploadRecord) =>
  redis.packed.set(recordKey(uploadId), record, { EX: secondsLeft(record.createdAt) });

/** Frees the viewer for a new upload, unless a newer upload already holds the key. */
async function releaseBusy(uploadId: string, userId: number) {
  if ((await redis.get(pendingKey(userId))) === uploadId) await redis.del(pendingKey(userId));
}

/** The scan's result, read from the workflow until it ends and then kept on the record. */
async function scanFor(uploadId: string, record: SearchUploadRecord): Promise<SearchUploadScan> {
  // A scan kept before hashes were taken lacks the field, and is read again.
  if (record.scan && (record.scan.state === 'failed' || record.scan.perceptualHash !== undefined))
    return record.scan;
  const workflow = await getWorkflow({
    client: internalOrchestratorClient,
    path: { workflowId: record.workflowId },
  });
  const scan = readSearchUploadScan(workflow);
  if (scan.state !== 'pending') {
    record.scan = scan;
    await Promise.all([saveRecord(uploadId, record), releaseBusy(uploadId, record.userId)]);
  }
  return scan;
}

/** The blob's verdict, read until it is rated and then kept on the record. */
async function blobFor(uploadId: string, record: SearchUploadRecord) {
  if (record.blobBlockedReason !== undefined)
    return { verdict: 'rated' as const, blockedReason: record.blobBlockedReason };
  const blob = await readBlobState(record.blobId);
  if (blob.verdict !== 'rated') return { verdict: 'pending' as const };
  record.blobBlockedReason = blob.blockedReason;
  record.blobLate = Date.now() - record.createdAt > SEARCH_UPLOAD_SCAN_TIMEOUT_MS;
  await saveRecord(uploadId, record);
  return { verdict: 'rated' as const, blockedReason: blob.blockedReason };
}

/** A scan that finished past the timeout is refused like one that never answered. */
const finishedLate = (scan: SearchUploadScan, createdAt: number) =>
  scan.state === 'done' &&
  !(scan.completedAt && Date.parse(scan.completedAt) - createdAt <= SEARCH_UPLOAD_SCAN_TIMEOUT_MS);

/** `scan-failed` is logged with every refusal, but not alerted. */
const NO_SOURCE_ALERT_REASONS: ReadonlySet<SearchUploadRefusal> = new Set([
  'minor',
  'blocked',
  'blob-blocked',
]);
/** The alert reason for a no-source upload's decision, for the status read and the sweep alike. */
const noSourceAlertReason = (decision: SearchUploadDecision) =>
  decision.verdict === 'refused' && NO_SOURCE_ALERT_REASONS.has(decision.reason)
    ? decision.reason
    : null;
/** `scan-incomplete`: by the sweep deadline, decide() kept throwing or the record was gone. */
type NoSourceAlertReason = SearchUploadRefusal | 'scan-incomplete';
export const NO_SOURCE_ALERT_TITLE = 'Upload search refusal (no source)';
const NO_SOURCE_ALERT_READ_DAYS = 7;
const NO_SOURCE_ALERTS_MAX = 1000;

type AlertRow = Insertable<DB['SearchUploadAlert']> & { createdAt: Date };

/** Ids, the reason and the time only: never the image's URL or blob id. */
export type NoSourceRefusalAlert = {
  reason: NoSourceAlertReason;
  userId: number;
  workflowId: string;
  at: string;
};

/**
 * Writes an upload's one row, or leaves the one it has: a write is tried again when an earlier try
 * failed or only seemed to. The lock is held to commit, so of two writers the second sees the row.
 */
async function writeAlertRow(row: AlertRow) {
  await kyselyWrite.transaction().execute(async (trx) => {
    const lockKey = `search-upload-alert:${row.workflowId}`;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx);
    const kept = await trx
      .selectFrom('SearchUploadAlert')
      .select('id')
      .where('workflowId', '=', row.workflowId)
      // Bounds the read to the createdAt index; an upload is decided within hours.
      .where('createdAt', '>=', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .limit(1)
      .executeTakeFirst();
    if (!kept) await trx.insertInto('SearchUploadAlert').values(row).execute();
  });
}

async function keepNoSourceAlert(alert: NoSourceRefusalAlert) {
  try {
    await writeAlertRow({
      userId: alert.userId,
      reason: alert.reason,
      workflowId: alert.workflowId,
      createdAt: new Date(alert.at),
    });
    return true;
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'search-upload-no-source-alert-failed',
      message: error instanceof Error ? error.message : String(error),
      reason: alert.reason,
      userId: alert.userId,
      workflowId: alert.workflowId,
      at: alert.at,
    });
    return false;
  }
}

/** Discord is an outside store, so the alert omits the workflow; it stays in the table. */
async function notifyNoSourceAlert(alert: NoSourceRefusalAlert) {
  const outcome = await notifyModAlert(
    NO_SOURCE_ALERT_TITLE,
    `Reason: ${alert.reason}\nUser: ${alert.userId}\nAt: ${alert.at}\nSee imageSearchUpload.noSourceRefusalAlerts`
  );
  if (outcome !== 'delivered')
    logToAxiom({
      type: 'error',
      name: 'search-upload-no-source-alert-undelivered',
      outcome,
      reason: alert.reason,
      userId: alert.userId,
      workflowId: alert.workflowId,
      at: alert.at,
    });
}

/** For the sweep's last word on an upload: moderators are told even when the row cannot be kept. */
async function alertNoSourceRefusal(alert: NoSourceRefusalAlert) {
  await keepNoSourceAlert(alert);
  await notifyNoSourceAlert(alert);
}

export async function getNoSourceRefusalAlerts(): Promise<NoSourceRefusalAlert[]> {
  const since = new Date(Date.now() - NO_SOURCE_ALERT_READ_DAYS * 24 * 60 * 60 * 1000);
  const rows = await kyselyRead
    .selectFrom('SearchUploadAlert')
    .select(['reason', 'userId', 'workflowId', 'createdAt'])
    .where('createdAt', '>=', since)
    .where('reason', '!=', KNOWN_MATCH)
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(NO_SOURCE_ALERTS_MAX)
    .execute();
  return rows.map(({ createdAt, reason, ...ids }) => ({
    reason: reason as NoSourceAlertReason,
    ...ids,
    at: createdAt.toISOString(),
  }));
}

export async function purgeNoSourceRefusalAlerts() {
  const before = new Date();
  before.setUTCFullYear(before.getUTCFullYear() - 1);
  const matchesBefore = new Date(Date.now() - KNOWN_MATCH_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const { numDeletedRows } = await kyselyWrite
    .deleteFrom('SearchUploadAlert')
    .where((eb) =>
      eb.or([
        eb.and([eb('reason', '!=', KNOWN_MATCH), eb('createdAt', '<', before)]),
        eb.and([eb('reason', '=', KNOWN_MATCH), eb('createdAt', '<', matchesBefore)]),
      ])
    )
    .executeTakeFirst();
  return Number(numDeletedRows);
}

const KNOWN_MATCH = 'known-match' satisfies SearchUploadRefusal;
/** How long a known-match row is kept, apart from the other rows in its table. */
export const KNOWN_MATCH_RETENTION_DAYS = 365;
/** A blocklist read slower than this refuses the upload. */
export const SEARCH_UPLOAD_MATCH_DEADLINE_MS = 5000;
const MATCHED_IMAGE_DEADLINE_MS = 2000;

/** The blocked entry the upload matches, null when none does, or undefined when that is unknown. */
async function matchFor(
  uploadId: string,
  record: SearchUploadRecord,
  perceptualHash: string | null
): Promise<BlockedImageMatch | null | undefined> {
  if (record.matchCleared) return null;
  let failure = perceptualHash ? 'timed out' : 'no hash';
  const lookup = async () =>
    perceptualHash ? findBlockedImageMatch(computePerceptualHash(perceptualHash)!) : undefined;
  const match = await withTimeoutFallback(
    lookup().catch((error) => {
      failure = error instanceof Error ? error.name : 'unknown';
      return undefined;
    }),
    SEARCH_UPLOAD_MATCH_DEADLINE_MS,
    undefined
  );
  if (match === undefined)
    logToAxiom({
      type: 'error',
      name: 'search-upload-match-unchecked',
      message: failure,
      userId: record.userId,
      workflowId: record.workflowId,
    });
  if (match === null) {
    record.matchCleared = true;
    await saveRecord(uploadId, record);
  }
  return match;
}

const NOT_FOUND = 'not found';

/** A blocked image that has the entry's hash; the blocklist itself names none. */
async function matchedImageId(hash: string) {
  const find = kyselyRead
    .selectFrom('Image')
    .select('id')
    .where('pHash', '=', hash)
    .where('ingestion', '=', ImageIngestionStatus.Blocked)
    .orderBy('id')
    .limit(1)
    .executeTakeFirst()
    .then((row) => (row ? String(row.id) : NOT_FOUND))
    .catch(() => NOT_FOUND);
  return withTimeoutFallback(find, MATCHED_IMAGE_DEADLINE_MS, NOT_FOUND);
}

/** The match is kept apart from the logs, which get no hash. */
async function keepMatch(record: SearchUploadRecord, match: BlockedImageMatch) {
  const imageId = await matchedImageId(match.hash);
  try {
    await writeAlertRow({
      userId: record.userId,
      reason: KNOWN_MATCH,
      workflowId: record.workflowId,
      createdAt: new Date(),
      matchedHash: match.hash,
      matchedReason: match.reason,
      matchedImageId: imageId,
    });
    return true;
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'search-upload-match-row-failed',
      message: (error as { code?: string })?.code ?? 'unknown',
      userId: record.userId,
      workflowId: record.workflowId,
    });
    return false;
  }
}

async function decide(uploadId: string, record: SearchUploadRecord) {
  const kept = await redis.packed.get<SearchUploadRefusal>(refusedKey(uploadId));
  if (kept)
    return {
      scan: record.scan,
      decision: { verdict: 'refused' as const, reason: kept },
      unsettled: false,
    };
  const scan = await scanFor(uploadId, record);
  const blob =
    scan.state === 'done' ? await blobFor(uploadId, record) : { verdict: 'pending' as const };
  let decision: SearchUploadDecision =
    finishedLate(scan, record.createdAt) || record.blobLate
      ? { verdict: 'refused', reason: 'timed-out' }
      : searchUploadVerdict(scan, blob, {
          timedOut: Date.now() - record.createdAt > SEARCH_UPLOAD_SCAN_TIMEOUT_MS,
        });
  let match: BlockedImageMatch | null | undefined = null;
  if (decision.verdict === 'ready' && scan.state === 'done') {
    match = await matchFor(uploadId, record, scan.perceptualHash);
    if (match !== null)
      decision = { verdict: 'refused', reason: match ? KNOWN_MATCH : 'match-unchecked' };
  }
  // A no-source refusal whose row is still to be kept: the sweep keeps the upload until it is.
  let unsettled = false;
  if (decision.verdict === 'refused') {
    const { reason } = decision;
    const keep = () =>
      redis.packed.set(refusedKey(uploadId), reason, {
        EX: secondsLeft(record.createdAt),
        NX: true,
      });
    const alertReason = record.source.kind === 'none' ? noSourceAlertReason(decision) : null;
    if (alertReason) {
      // Kept only once its alert row is, so an alert lost on the way is sent by the next decide.
      unsettled = true;
      const claimed = await redis.set(alertClaimKey(uploadId), '1', {
        NX: true,
        EX: ALERT_CLAIM_SECONDS,
      });
      if (claimed !== null) {
        const alert = {
          reason: alertReason,
          userId: record.userId,
          workflowId: record.workflowId,
          at: new Date().toISOString(),
        };
        try {
          if (await keepNoSourceAlert(alert)) {
            await keep();
            unsettled = false;
            void notifyNoSourceAlert(alert);
          }
        } finally {
          await redis.del(alertClaimKey(uploadId));
        }
      }
    } else if (match) {
      // A row that could not be written is tried again by the sweep for an upload with no source. Any
      // other upload is written again only if it is read again; until then there is the logged error.
      unsettled = true;
      const claimed = await redis.set(alertClaimKey(uploadId), '1', {
        NX: true,
        EX: ALERT_CLAIM_SECONDS,
      });
      if (claimed !== null) {
        try {
          if (await keepMatch(record, match)) {
            await keep();
            unsettled = false;
          }
        } finally {
          await redis.del(alertClaimKey(uploadId));
        }
      }
    } else await keep();
    await releaseBusy(uploadId, record.userId);
    countSearchUpload('refused');
    logToAxiom({
      type: 'info',
      name: 'search-upload-refused',
      userId: record.userId,
      workflowId: record.workflowId,
      reason: decision.reason,
      payload: { sourceKind: record.source.kind, sourceId: String(record.source.id) },
    });
  }
  return { scan, decision, unsettled };
}

/**
 * A timed-out upload's content verdict, read on past the timeout for the sweep: the alert reason,
 * null when there is none, or undefined while the scan or the blob verdict is still to come.
 */
async function lateContent(
  uploadId: string,
  record: SearchUploadRecord
): Promise<SearchUploadRefusal | null | undefined> {
  const scan = await scanFor(uploadId, record);
  if (scan.state === 'pending') return undefined;
  const blob =
    scan.state === 'done' ? await blobFor(uploadId, record) : { verdict: 'pending' as const };
  const verdict = searchUploadVerdict(scan, blob, { timedOut: false });
  if (verdict.verdict === 'pending') return undefined;
  return noSourceAlertReason(verdict);
}

const SWEEP_KEY = REDIS_SYS_KEYS.SYSTEM.SEARCH_UPLOAD_NO_SOURCE_SWEEP;
/** The uploader's own poll usually decides first; the sweep leaves an upload this long. */
export const NO_SOURCE_SWEEP_GRACE_MS = 60 * 1000;
/** Past the scan timeout, so any upload still undecided here will not be decided by waiting. */
export const NO_SOURCE_SWEEP_DEADLINE_MS = 20 * 60 * 1000;
export const NO_SOURCE_SWEEP_BATCH = 200;

/** Kept on the sweep entry itself, so an upload whose record is gone can still be alerted. */
type NoSourceSweepEntry = {
  uploadId: string;
  userId: number;
  workflowId: string;
  createdAt: number;
};

async function enqueueNoSourceSweep({
  uploadId,
  userId,
  workflowId,
  createdAt,
}: NoSourceSweepEntry) {
  const entry: NoSourceSweepEntry = { uploadId, userId, workflowId, createdAt };
  await sysRedis.zAdd(SWEEP_KEY, { score: createdAt, value: JSON.stringify(entry) });
}

function parseSweepEntry(member: string): NoSourceSweepEntry | undefined {
  try {
    const entry = JSON.parse(member) as Partial<NoSourceSweepEntry>;
    if (
      typeof entry.uploadId === 'string' &&
      typeof entry.userId === 'number' &&
      typeof entry.workflowId === 'string' &&
      typeof entry.createdAt === 'number'
    )
      return entry as NoSourceSweepEntry;
  } catch {}
  return undefined;
}

/**
 * Decides every no-source upload the uploader has not, so a refusal is kept and alerted without a
 * poll. Oldest first, at most one batch a run. A `timed-out` upload stays queued until its scan and
 * blob verdicts are final, and is alerted on them. `scan-incomplete` fires when no final verdict has
 * come by the deadline, or the record is gone; only the run that removes its entry alerts it.
 */
export async function sweepNoSourceUploads(now = Date.now()) {
  const due = now - NO_SOURCE_SWEEP_GRACE_MS;
  const members = (
    await sysRedis.zRange(SWEEP_KEY, -Infinity, due, {
      BY: 'SCORE',
      LIMIT: { offset: 0, count: NO_SOURCE_SWEEP_BATCH },
    })
  ).map((member) => (Buffer.isBuffer(member) ? member.toString('utf8') : String(member)));

  const counts = { decided: 0, incomplete: 0, waiting: 0 };
  for (const member of members) {
    const entry = parseSweepEntry(member);
    if (!entry) {
      // Unreadable, so it can name no one; logged rather than left to block the oldest slot.
      await sysRedis.zRem(SWEEP_KEY, member);
      logToAxiom({
        type: 'error',
        name: 'search-upload-no-source-sweep-unreadable',
        payload: { member },
      });
      continue;
    }
    let decided = false;
    let vanished = false;
    let matched = false;
    let lateReason: SearchUploadRefusal | null = null;
    try {
      const record = await redis.packed.get<SearchUploadRecord>(recordKey(entry.uploadId));
      if (!record) vanished = true;
      else {
        const { decision, unsettled } = await decide(entry.uploadId, record);
        matched = decision.verdict === 'refused' && decision.reason === KNOWN_MATCH;
        if (decision.verdict === 'refused' && decision.reason === 'timed-out') {
          const late = await lateContent(entry.uploadId, record);
          decided = late !== undefined;
          lateReason = late ?? null;
        } else decided = decision.verdict !== 'pending' && !unsettled;
      }
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'search-upload-no-source-sweep-failed',
        message: error instanceof Error ? error.message : String(error),
        userId: entry.userId,
        workflowId: entry.workflowId,
      });
    }
    if (decided) {
      if ((await sysRedis.zRem(SWEEP_KEY, member)) && lateReason)
        await alertNoSourceRefusal({
          reason: lateReason,
          userId: entry.userId,
          workflowId: entry.workflowId,
          at: new Date(now).toISOString(),
        });
      counts.decided++;
    } else if (vanished || now - entry.createdAt >= NO_SOURCE_SWEEP_DEADLINE_MS) {
      // A match raises no alert, even when its row could not be written by now.
      if ((await sysRedis.zRem(SWEEP_KEY, member)) && !matched) {
        await alertNoSourceRefusal({
          reason: 'scan-incomplete',
          userId: entry.userId,
          workflowId: entry.workflowId,
          at: new Date(now).toISOString(),
        });
        counts.incomplete++;
      }
    } else counts.waiting++;
  }
  const left =
    members.length < NO_SOURCE_SWEEP_BATCH
      ? 0
      : Math.max(0, (await sysRedis.zCount(SWEEP_KEY, -Infinity, due)) - counts.waiting);
  if (left)
    logToAxiom({
      type: 'warning',
      name: 'search-upload-no-source-sweep-backlog',
      payload: { left },
    });
  return { ...counts, left };
}

/** `failed`: a check failed, so the image was never judged; the uploader may try again. */
export type SearchUploadStatus = SearchUploadVerdict | 'failed';

const refusalMessage = (reason: SearchUploadRefusal) =>
  checkFailed(reason) ? SEARCH_UPLOAD_SCAN_FAILED_MESSAGE : SEARCH_UPLOAD_REFUSED_MESSAGE;

export async function getSearchUploadStatus({
  userId,
  uploadId,
}: {
  userId: number;
  uploadId: string;
}): Promise<{ status: SearchUploadStatus; message?: string }> {
  const record = await ownedUpload(userId, uploadId);
  const { decision } = await decide(uploadId, record);
  if (decision.verdict === 'refused')
    return {
      status: checkFailed(decision.reason) ? 'failed' : 'refused',
      message: refusalMessage(decision.reason),
    };
  return { status: decision.verdict };
}

/** The image to search from: re-checked on every page. */
export async function resolveSearchUploadAnchor({
  userId,
  uploadId,
  url,
}: {
  userId: number;
  uploadId: string;
  /** The blob's URL, sent again by the client: only the blob id is kept, so it must match. */
  url: string;
}) {
  const record = await ownedUpload(userId, uploadId);
  const urlHash = hashUrl(url);
  if (
    uploadedSourceBlobId(url) !== record.blobId ||
    (urlHash !== record.urlHash && !(await redis.exists(urlKey(uploadId, urlHash))))
  )
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'That is not the uploaded image.' });
  const { scan, decision } = await decide(uploadId, record);
  if (decision.verdict !== 'ready' || scan?.state !== 'done')
    throw new TRPCError({
      code: decision.verdict === 'pending' ? 'PRECONDITION_FAILED' : 'FORBIDDEN',
      message:
        decision.verdict === 'refused'
          ? refusalMessage(decision.reason)
          : decision.verdict === 'pending'
          ? 'The image is still being checked.'
          : SEARCH_UPLOAD_REFUSED_MESSAGE,
    });
  return { nsfwLevel: scan.nsfwLevel, imageUrl: url };
}
