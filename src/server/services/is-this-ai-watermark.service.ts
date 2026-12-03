import type { WorkflowStepTemplate } from '@civitai/orchestration-client';
import { TRPCError } from '@trpc/server';
import { randomUUID } from 'crypto';
import type { NextApiRequest } from 'next';
import { logToAxiom } from '~/server/logging/client';
import { redis, REDIS_KEYS, type RedisKeyTemplateCache } from '~/server/redis/client';
import { uploadedSourceBlobId } from '~/server/services/blocks/block-generation-source.service';
import { readBlobState } from '~/server/services/orchestrator/blobRatings';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { blobAir } from '~/server/services/orchestrator/consumer-blob-scan';
import { systemOrchestratorFetch } from '~/server/services/orchestrator/system-token';
import { getWorkflow, submitWorkflowWithRetry } from '~/server/services/orchestrator/workflows';
import { withDistributedLock } from '~/server/utils/distributed-lock';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import { id3TagLength, isMpegFrameSync } from '~/shared/utils/mp3-magic-bytes';
import type { SessionUser } from '~/types/session';

/** The only thing a refused check's owner is told: never why. */
export const WATERMARK_CHECK_REFUSED_MESSAGE = "We can't check this file.";

/** A check can be polled this long; the orchestrator keeps the blob on its own schedule. */
export const WATERMARK_CHECK_TTL_MS = 60 * 60 * 1000;
/** A scan with no verdict by now is refused, never left pending. */
export const WATERMARK_CHECK_SCAN_TIMEOUT_MS = 10 * 60 * 1000;

export const WATERMARK_CHECK_TAG = 'is-this-ai';

/** New checks per user per 24 hours. The site's system account pays for each one. */
export const WATERMARK_CHECK_DAILY_LIMIT = 100;
/** New checks across the site per 24 hours: the system account's ceiling. */
export const WATERMARK_CHECK_GLOBAL_DAILY_LIMIT = 5000;
// The rate-limit engine keys a bucket by user id, so one shared id makes one site-wide bucket.
const GLOBAL_BUCKET_USER = { id: 0 } as SessionUser;

/** The blob key ends in an extension the orchestrator takes from the declared type. */
const SCANNED_KEY = /\.(jpg|jpeg|png|webp|mp4)$/i;
// Audio is never scanned, so an .mp3 key passes only on its bytes.
const MP3_KEY = /\.mp3$/i;
// An ID3 tag can carry cover art; one past this is not read.
const MAX_ID3_TAG_BYTES = 4 * 1024 * 1024;

/**
 * What the caller sees. A file the scan or the byte check refused and a check that failed are the
 * same `cannot_check`, so the response never says whether the scan blocked a file.
 */
export type WatermarkCheckStatus =
  | { status: 'pending' }
  | { status: 'done'; found: boolean }
  | { status: 'cannot_check' }
  | { status: 'quota' };

/** How a check ended, kept server-side; `refused` and `unavailable` both reach the caller as `cannot_check`. */
type Terminal =
  | { status: 'done'; found: boolean }
  | { status: 'refused' }
  | { status: 'unavailable' }
  // Which cap refused, for the outcome log only.
  | { status: 'quota'; cap: 'user' | 'site' };

function toStatus(result: Terminal): WatermarkCheckStatus {
  if (result.status === 'refused' || result.status === 'unavailable')
    return { status: 'cannot_check' };
  if (result.status === 'quota') return { status: 'quota' };
  return result;
}

/** Ids only, never the blob's URL or anything the scan said. */
type CheckRecord = {
  userId: number;
  blobId: string;
  createdAt: number;
  workflowId?: string;
  result?: Terminal;
};

const recordKey = (checkId: string) =>
  `${REDIS_KEYS.CACHES.IS_THIS_AI_CHECK}:${checkId}` as RedisKeyTemplateCache;
const refKey = (userId: number, blobId: string) =>
  `${REDIS_KEYS.CACHES.IS_THIS_AI_CHECK_REF}:${userId}:${blobId}` as RedisKeyTemplateCache;

const secondsLeft = (createdAt: number) =>
  Math.max(1, Math.ceil((createdAt + WATERMARK_CHECK_TTL_MS - Date.now()) / 1000));

const claimDailyBucket = (keyName: string, limit: number, user: SessionUser, req: NextApiRequest) =>
  claimRateLimitAttempt({
    rules: [{ limit, period: 24 * 60 * 60 }],
    keyName,
    scope: 'isThisAi.checkWatermark',
    user,
    req,
  });

/**
 * Counts one daily check, against the user's cap and the site's, before anything is submitted.
 * Never refunded once both admit: a failed submit still costs the system account. An unreadable
 * store refuses.
 */
async function claimDailyCheck(
  userId: number,
  req: NextApiRequest
): Promise<'user' | 'site' | undefined> {
  const atCap = (error: unknown) =>
    error instanceof TRPCError && error.code === 'TOO_MANY_REQUESTS';
  // The user's own cap first, so a user at it cannot use up the site's. Only the id, so
  // moderators are counted too.
  let user;
  try {
    user = await claimDailyBucket(
      'isThisAi:daily-check',
      WATERMARK_CHECK_DAILY_LIMIT,
      { id: userId } as SessionUser,
      req
    );
  } catch (error) {
    if (atCap(error)) return 'user';
    throw error;
  }
  try {
    const site = await claimDailyBucket(
      'isThisAi:global',
      WATERMARK_CHECK_GLOBAL_DAILY_LIMIT,
      GLOBAL_BUCKET_USER,
      req
    );
    await site();
  } catch (error) {
    // Nothing ran, so the site's refusal does not cost the user a check.
    await user.refund();
    if (atCap(error)) return 'site';
    throw error;
  }
  await user();
}

/** Registers a check of an uploaded blob and returns at once; the client polls its status. */
export async function startWatermarkCheck({
  userId,
  uploadUrl,
  req,
}: {
  userId: number;
  uploadUrl: string;
  req: NextApiRequest;
}) {
  const blobId = uploadedSourceBlobId(uploadUrl);
  if (!blobId || !(SCANNED_KEY.test(blobId) || MP3_KEY.test(blobId)))
    throw new TRPCError({ code: 'BAD_REQUEST', message: WATERMARK_CHECK_REFUSED_MESSAGE });

  const existing = await redis.packed.get<string>(refKey(userId, blobId));
  if (existing && (await redis.packed.get<CheckRecord>(recordKey(existing))))
    return { checkId: existing };

  const cap = await claimDailyCheck(userId, req);
  const result: Terminal | undefined = cap ? { status: 'quota', cap } : undefined;

  const checkId = randomUUID();
  const record: CheckRecord = { userId, blobId, createdAt: Date.now() };
  if (result) {
    await finish(checkId, record, result);
    return { checkId };
  }
  const ttl = secondsLeft(record.createdAt);
  await Promise.all([
    redis.packed.set(recordKey(checkId), record, { EX: ttl }),
    redis.packed.set(refKey(userId, blobId), checkId, { EX: ttl }),
  ]);
  return { checkId };
}

/** First `length` bytes from `start` of a blob, or null when they cannot be read. */
async function readBlobBytes(blobId: string, start: number, length: number) {
  const response = await systemOrchestratorFetch(
    `/v2/consumer/blobs/${encodeURIComponent(blobId)}`,
    { headers: { Range: `bytes=${start}-${start + length - 1}` }, timeoutMs: 15_000 }
  ).catch(() => null);
  if (!response?.ok || !response.body) return null;
  // A server that ignores Range sends the whole object from byte 0.
  const skip = response.status === 206 ? 0 : start;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < skip + length) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const all = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return all.subarray(skip, skip + length);
}

/** Real MP3 audio: a frame sync at byte 0, or right after the ID3 tag. An ID3 tag alone is not. */
async function isMp3Audio(blobId: string) {
  const head = await readBlobBytes(blobId, 0, 10);
  if (!head) return false;
  const tagLength = id3TagLength(head);
  if (!tagLength) return isMpegFrameSync(head);
  if (tagLength > MAX_ID3_TAG_BYTES) return false;
  const frame = await readBlobBytes(blobId, tagLength, 4);
  return !!frame && isMpegFrameSync(frame);
}

type Gate = 'clear' | 'pending' | 'refused';

async function scanGate(record: CheckRecord): Promise<Gate> {
  if (MP3_KEY.test(record.blobId)) return (await isMp3Audio(record.blobId)) ? 'clear' : 'refused';
  const blob = await readBlobState(record.blobId);
  if (blob.verdict === 'rated') {
    if (blob.blockedReason) return 'refused';
    // `na` (or no level) means the scan never rated the blob: not a verdict, so it waits like one
    // still being scanned.
    const level = blob.nsfwLevel?.trim().toLowerCase();
    if (level && level !== 'na') return 'clear';
  }
  return Date.now() - record.createdAt > WATERMARK_CHECK_SCAN_TIMEOUT_MS ? 'refused' : 'pending';
}

// The submit runs inside a status poll, which must not hang on a slow orchestrator.
const SUBMIT_BOUNDS = { perAttemptTimeoutMs: 15_000, deadlineMs: 20_000 };

/**
 * Submitted as the site's system account, which pays; the user's own Buzz is never touched.
 * `retry` is a busy queue (429), a workflow that exists but was not returned (409), or no response.
 */
async function submitCheck(record: CheckRecord, checkId: string) {
  const { data, response } = await submitWorkflowWithRetry(
    {
      client: internalOrchestratorClient,
      body: {
        // The orchestrator accepts only [A-Za-z0-9_-] here, and dedupes on (user, externalId) so a
        // repeated submit is safe.
        externalId: `${WATERMARK_CHECK_TAG}-${checkId}`,
        tags: ['civitai', WATERMARK_CHECK_TAG],
        metadata: { purpose: WATERMARK_CHECK_TAG, userId: record.userId },
        currencies: [],
        // The client's step union predates watermarkDetection.
        steps: [
          { $type: 'watermarkDetection', input: { mediaUrl: blobAir(record.blobId) } },
        ] as unknown as WorkflowStepTemplate[],
      },
    },
    SUBMIT_BOUNDS
  );
  if (data?.id) return data.id;
  // 409: the orchestrator holds a workflow for this externalId but could not return it.
  return !response || response.status === 429 || response.status === 409 ? 'retry' : undefined;
}

type DetectionOutput = { detected?: boolean };

const PERMANENT_READ_ERRORS = new Set<TRPCError['code']>([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
]);

async function readResult(workflowId: string): Promise<Terminal | { status: 'pending' }> {
  // Its error describes the system account, so it never reaches the caller. A read the
  // orchestrator refuses ends the check; any other failure is asked again on the next poll.
  let workflow;
  try {
    workflow = await getWorkflow({ client: internalOrchestratorClient, path: { workflowId } });
  } catch (error) {
    return error instanceof TRPCError && PERMANENT_READ_ERRORS.has(error.code)
      ? { status: 'unavailable' }
      : { status: 'pending' };
  }
  switch (workflow.status) {
    case 'succeeded': {
      const output = (workflow.steps?.[0] as { output?: DetectionOutput } | undefined)?.output;
      return typeof output?.detected === 'boolean'
        ? { status: 'done', found: output.detected }
        : { status: 'unavailable' };
    }
    case 'failed':
    case 'expired':
    case 'canceled':
      return { status: 'unavailable' };
    default:
      return { status: 'pending' };
  }
}

/** Deletion hook, a no-op for now. Blobs are keyed by content hash, so one blob can be another user's file too. */
const afterWatermarkCheck: (record: CheckRecord) => Promise<void> = async () => undefined;

/** The Axiom outcome: `quota:site` is a day the site-wide ceiling ran out. */
function outcomeOf(result: Terminal) {
  if (result.status === 'done') return `found:${result.found}`;
  if (result.status === 'quota') return `quota:${result.cap}`;
  return result.status;
}

async function finish(
  checkId: string,
  record: CheckRecord,
  result: Terminal
): Promise<WatermarkCheckStatus> {
  record.result = result;
  const writes: Promise<unknown>[] = [
    redis.packed.set(recordKey(checkId), record, { EX: secondsLeft(record.createdAt) }),
  ];
  // Only an answer is reused. Every other end drops the ref alike, so a retry's check id never
  // says whether the scan refused the file.
  if (result.status !== 'done') writes.push(redis.del(refKey(record.userId, record.blobId)));
  await Promise.all(writes);
  await afterWatermarkCheck(record);
  logToAxiom({
    type: 'info',
    name: 'is-this-ai-watermark-check',
    userId: record.userId,
    workflowId: record.workflowId,
    payload: { outcome: outcomeOf(result) },
  });
  return toStatus(result);
}

/** Submits a check that has no workflow yet. Runs under the check's submit lock. */
async function submitOnce(checkId: string): Promise<WatermarkCheckStatus> {
  // Re-read under the lock: another poll may have submitted it meanwhile.
  const record = await redis.packed.get<CheckRecord>(recordKey(checkId));
  if (!record) return { status: 'pending' };
  if (record.result) return toStatus(record.result);
  if (record.workflowId) return { status: 'pending' };

  // A submit that throws (no response, or timed out) may have been accepted: retried like a busy
  // queue, whose same externalId the orchestrator dedupes, rather than ended and left unrecorded.
  const workflowId = await submitCheck(record, checkId).catch(() => 'retry' as const);
  if (workflowId === 'retry')
    return Date.now() - record.createdAt > WATERMARK_CHECK_SCAN_TIMEOUT_MS
      ? finish(checkId, record, { status: 'unavailable' })
      : { status: 'pending' };
  if (!workflowId) return finish(checkId, record, { status: 'unavailable' });
  record.workflowId = workflowId;
  await redis.packed.set(recordKey(checkId), record, { EX: secondsLeft(record.createdAt) });
  return { status: 'pending' };
}

export async function getWatermarkCheckStatus({
  userId,
  checkId,
}: {
  userId: number;
  checkId: string;
}): Promise<WatermarkCheckStatus> {
  const record = await redis.packed.get<CheckRecord>(recordKey(checkId));
  // The system account can read every check's workflow, so this is the only owner check.
  if (!record || record.userId !== userId)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Check not found. Upload the file again.' });
  if (record.result) return toStatus(record.result);

  if (!record.workflowId) {
    const gate = await scanGate(record);
    if (gate === 'pending') return { status: 'pending' };
    if (gate === 'refused') return finish(checkId, record, { status: 'refused' });
    // One submit per check, whatever the number of polls in flight: each submit is paid. A poll
    // that loses the lock, or cannot take it, waits for the next.
    const submitted = await withDistributedLock(
      { key: `is-this-ai-submit:${checkId}`, ttl: 30, maxRetries: 0 },
      () => submitOnce(checkId)
    );
    return submitted ?? { status: 'pending' };
  }

  const result = await readResult(record.workflowId);
  return result.status === 'pending' ? result : finish(checkId, record, result);
}
