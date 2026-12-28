// Server-only: the client-safe parse and decision are in $lib/dataset-rating.
import { REDIS_KEYS, REDIS_SYS_KEYS } from '@civitai/redis';
import { refreshBlob } from '@civitai/orchestration-client';
import type { SessionUser } from '@civitai/auth';
import { logToAxiom, safeError } from './axiom';
import { flagVariant } from './flipt';
import { orchestratorClient } from './orchestrator';
import { mainAppRateImage } from './main-app-rating';
import { getCacheRedis, getSysRedis } from './redis';
import {
  isStoredRating,
  parseMatureLevel,
  RATER_MODEL,
  type DatasetRating,
  type StoredRating,
  type SubmitRating,
} from '$lib/dataset-rating';
import { isImageAir } from '$lib/media';
import type { OrchestratorClient } from '$lib/orchestrator-core';
import type { MatureCount } from '$lib/train-core';

/** Variant flag: off, or no variant this code knows, means datasets are counted from the upload rating. */
export const DATASET_RATING_FLAG = 'trainingStudioDatasetRatingV2';

/** How long one dataset's rating job may run. Images it doesn't reach stay unrated (upload rating). */
export const DATASET_RATING_DEADLINE_MS = 30_000;
/** Rating calls in flight per job. */
export const DATASET_RATING_CONCURRENCY = 2;
/** Per user per fixed one-hour window (from their first), across pods: jobs started on their own to
 *  carry on a job that ran out of time. Per user, so it bounds each of their datasets too. */
export const DATASET_RATING_CONTINUATIONS_PER_HOUR = 3;
/** Per user per UTC day, across pods: images sent to the rater, and Review's count requests.
 *  The main app enforces its own rolling-24h limit on the rating endpoint ('dataset-rating.daily' in
 *  src/shared/constants/usage-limits.ts) as a separate backstop; keep that one at least this high. */
export const DATASET_RATING_DAILY_CALLS = 5000;
export const DATASET_RATING_DAILY_LOOKUPS = 2000;
/** Per user per UTC day: dataset files Review reads to see whether they're ready to train. */
export const UPLOAD_READINESS_DAILY_PROBES = 20_000;

type DailyKind = 'calls' | 'lookups' | 'probes';
const DAILY_LIMITS: Record<DailyKind, number> = {
  calls: DATASET_RATING_DAILY_CALLS,
  lookups: DATASET_RATING_DAILY_LOOKUPS,
  probes: UPLOAD_READINESS_DAILY_PROBES,
};
const CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
const KEY = REDIS_KEYS.TRAINING.STUDIO_DATASET_RATING;
const DAILY_KEY = REDIS_KEYS.TRAINING.STUDIO_DATASET_RATING_DAILY;
const SENT_KEY = REDIS_KEYS.TRAINING.STUDIO_DATASET_RATING_SENT;
/**
 * Until this date a rating the cache cluster does not hold is also read from system Redis, where
 * ratings were written before they moved. Without it, an image rated before the move would read as
 * unrated and be sent to the rater again. Past it, delete the fallback (`sysCacheKey`, the branch in
 * readRatings) and REDIS_SYS_KEYS.TRAINING.STUDIO_DATASET_RATING with it.
 */
export const DATASET_RATING_SYS_FALLBACK_UNTIL = new Date('2027-01-15T00:00:00Z');
const SYS_KEY = REDIS_SYS_KEYS.TRAINING.STUDIO_DATASET_RATING;
/** How long a blob sent to the rater is not sent again. The marker is on the cache cluster: one
 *  evicted early sends that blob once more, within the daily allowance. */
const SENT_TTL_SECONDS = 7 * 24 * 60 * 60;
/** A send that got no verdict is retried after this, doubling with each try up to SENT_TTL_SECONDS:
 *  the rater's answer to it is never stored, so only another send can rate the image. */
const NO_VERDICT_RETRY_SECONDS = 10 * 60;
/** The longest one pod stops sending for everyone after the all-users limit refuses: past it, one job
 *  asks again, so the pod resumes soon after the limit is reset or raised. */
const GLOBAL_PAUSE_MAX_MS = 5 * 60 * 1000;
// By rater and mature level: a verdict at one level is not a verdict at another. Blob ids are
// case-insensitive.
const cacheKey = (level: number, blobId: string) =>
  `${KEY}:${RATER_MODEL}:m${level}:${blobId.trim().toLowerCase()}` as const;
const sysCacheKey = (level: number, blobId: string) =>
  `${SYS_KEY}:${RATER_MODEL}:m${level}:${blobId.trim().toLowerCase()}` as const;

const sentKey = (level: number, blobId: string) =>
  `${SENT_KEY}:${RATER_MODEL}:m${level}:${blobId.trim().toLowerCase()}` as const;
const sendTriesKey = (level: number, blobId: string) => `${sentKey(level, blobId)}:tries` as const;

const dailyKey = (kind: DailyKind, userId: number) =>
  `${DAILY_KEY}:${kind}:${userId}:${new Date().toISOString().slice(0, 10)}` as const;

/** Take up to `want` units of today's `kind` allowance for this user: how many were granted, and the
 *  day's key they were taken from (a give-back must go to that day, not the day it finishes on). A
 *  Redis failure grants none, which leaves images on their upload rating. */
async function claimAllowance(
  kind: DailyKind,
  userId: number,
  want: number
): Promise<{ granted: number; key: ReturnType<typeof dailyKey> }> {
  const key = dailyKey(kind, userId);
  if (want <= 0) return { granted: 0, key };
  const limit = DAILY_LIMITS[kind];
  try {
    const total = await addToDaily(key, want);
    if (!Number.isFinite(total)) return { granted: 0, key };
    const granted = Math.max(0, Math.min(want, limit - (total - want)));
    if (granted < want) await addToDaily(key, -(want - granted)).catch(() => undefined);
    return { granted, key };
  } catch {
    return { granted: 0, key };
  }
}

const DAILY_TTL_SECONDS = 2 * 24 * 60 * 60;

/** Adds `by` (negative gives back) to a day's count on the cache cluster and answers the total:
 *  SET NX EX + INCRBY in one MULTI on the one key, so the count always carries its TTL, even when
 *  a give-back lands after the cluster evicted it. A give-back that would leave the count below
 *  zero adds the deficit back, so it never grants more than the day's limit. */
async function addToDaily(key: ReturnType<typeof dailyKey>, by: number): Promise<number> {
  const redis = getCacheRedis();
  const reply = await redis
    .multi()
    .set(key, '0', { NX: true, EX: DAILY_TTL_SECONDS })
    .incrBy(key, by)
    .exec();
  const total = Number((reply as unknown[] | null)?.[1]);
  if (by < 0 && total < 0) return redis.incrBy(key, -total);
  return total;
}

const continuationKey = (userId: number) => `${DAILY_KEY}:continuations:${userId}` as const;
const CONTINUATION_WINDOW_SECONDS = 60 * 60;

/** Take one of this hour's continuations for the user. A Redis failure takes none. */
async function claimContinuation(userId: number): Promise<boolean> {
  const key = continuationKey(userId);
  try {
    const reply = await getCacheRedis()
      .multi()
      .set(key, '0', { NX: true, EX: CONTINUATION_WINDOW_SECONDS })
      .incrBy(key, 1)
      .exec();
    const taken = Number((reply as unknown[] | null)?.[1]);
    return Number.isFinite(taken) && taken <= DATASET_RATING_CONTINUATIONS_PER_HOUR;
  } catch {
    return false;
  }
}

export async function claimDaily(kind: DailyKind, userId: number, want: number): Promise<number> {
  return (await claimAllowance(kind, userId, want)).granted;
}

/** Like claimDaily, with a way to give back units the caller didn't use (to the day they were claimed on). */
export async function claimDailyReturnable(
  kind: DailyKind,
  userId: number,
  want: number
): Promise<{ granted: number; giveBack: (n: number) => Promise<void> }> {
  const { granted, key } = await claimAllowance(kind, userId, want);
  return { granted, giveBack: (n) => returnDaily(key, Math.min(n, granted)) };
}

async function returnDaily(key: ReturnType<typeof dailyKey>, n: number): Promise<void> {
  if (n <= 0) return;
  try {
    await addToDaily(key, -n);
  } catch {
    // best-effort: the allowance is just smaller for the rest of the day
  }
}

/** The v2 rating for this user's datasets, or undefined when it is off for them. */
export async function datasetRatingFor(user: SessionUser): Promise<DatasetRating | undefined> {
  const matureLevel = parseMatureLevel(await flagVariant(DATASET_RATING_FLAG, user));
  if (matureLevel === null) return undefined;
  return { matureLevel, read: (blobKeys) => readRatings(matureLevel, blobKeys) };
}

async function readRatings(level: number, blobKeys: string[]): Promise<Map<string, StoredRating>> {
  const ratings = new Map<string, StoredRating>();
  if (blobKeys.length === 0) return ratings;
  try {
    // packed.mGet on the cluster client reads key by key (grouped per node), never one MGET, so
    // keys in different slots are fine.
    const values = await getCacheRedis().packed.mGet<unknown>(
      blobKeys.map((k) => cacheKey(level, k))
    );
    values.forEach((value, i) => {
      if (isStoredRating(value)) ratings.set(blobKeys[i]!, value);
    });
  } catch (err) {
    console.warn('[training-studio] dataset rating cache read failed', safeError(err));
  }
  const missing = blobKeys.filter((k) => !ratings.has(k));
  if (missing.length && Date.now() < DATASET_RATING_SYS_FALLBACK_UNTIL.getTime()) {
    try {
      const values = await getSysRedis().packed.mGet<unknown>(
        missing.map((k) => sysCacheKey(level, k))
      );
      values.forEach((value, i) => {
        if (isStoredRating(value)) ratings.set(missing[i]!, value);
      });
    } catch (err) {
      console.warn('[training-studio] dataset rating fallback read failed', safeError(err));
    }
  }
  return ratings;
}

async function withoutRatings(level: number, blobKeys: string[]): Promise<string[]> {
  const ratings = await readRatings(level, blobKeys);
  return blobKeys.filter((k) => !ratings.has(k));
}

async function writeRating(level: number, blobKey: string, rating: StoredRating): Promise<void> {
  try {
    await getCacheRedis().packed.set(cacheKey(level, blobKey), rating, { EX: CACHE_TTL_SECONDS });
  } catch {
    // best-effort: the image stays unrated and the next job rates it again
  }
}

type RateResult =
  | { rating: StoredRating }
  /** `notSent`: nothing reached the rater, so the blob may be sent again. */
  | { rating: null; retryAfterMs?: number; limited?: boolean; global?: true; notSent?: true };

/** Blob ids are base32 keys, optionally with a file extension; anything else is never sent. */
const BLOB_ID = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9]+)?$/;

/** Only an image extension the uploader accepts; a key with no extension says nothing about its media. */
export const isRateableKey = isImageAir;

/** Who a rating is for: the user's orchestrator client, their session cookie for the main app, and
 *  their mature level, which keys the cache (the main app reads the same flag for its verdict). */
export interface RatingCaller {
  client: OrchestratorClient;
  cookie: string;
  matureLevel: number;
}

/** One image through the v2 rater, free to the user; the main app scans on the system token. The blob
 *  id is the only gate: any token can refresh any blob, so this proves nothing about ownership, and the
 *  per-user and global caps are what bound the cost. Anything but a verdict is null. */
export async function rateImage(
  caller: RatingCaller,
  blobId: string,
  signal: AbortSignal
): Promise<RateResult> {
  if (!BLOB_ID.test(blobId)) return { rating: null, notSent: true };
  let url: string | null | undefined;
  try {
    url = (await refreshBlob({ client: caller.client, path: { blobId }, signal })).data?.url;
  } catch {
    return { rating: null, notSent: true };
  }
  if (!url) return { rating: null, notSent: true };
  try {
    const answer = await mainAppRateImage(caller.cookie, blobId, url, caller.matureLevel, signal);
    if (!answer) return { rating: null };
    if ('refused' in answer) return { rating: null, notSent: true };
    if ('limited' in answer)
      return {
        rating: null,
        limited: true,
        retryAfterMs: answer.retryAfterMs,
        ...(answer.global && { global: true as const }),
        notSent: true,
      };
    return answer.mature === null ? { rating: null } : { rating: { mature: answer.mature } };
  } catch {
    return { rating: null };
  }
}

/** Claim a blob's send, so a call that failed after reaching the rater, or never answered, is not sent
 *  again by every view, poll and pod until its marker expires. A Redis failure claims nothing. */
async function claimSend(level: number, blobKey: string): Promise<boolean> {
  try {
    const set = await getCacheRedis().set(sentKey(level, blobKey), '1', {
      NX: true,
      EX: SENT_TTL_SECONDS,
    });
    return set !== null;
  } catch {
    return false;
  }
}

/** The keys with no sent marker. A Redis failure answers none, like claimSend. */
async function unsentKeys(level: number, blobKeys: string[]): Promise<string[]> {
  if (blobKeys.length === 0) return [];
  try {
    const sent = await getCacheRedis().mGet(blobKeys.map((k) => sentKey(level, k)));
    return blobKeys.filter((_, i) => sent[i] == null);
  } catch {
    return [];
  }
}

async function releaseSend(level: number, blobKey: string): Promise<void> {
  try {
    await getCacheRedis().del(sentKey(level, blobKey));
  } catch {
    // best-effort: the blob waits out the marker on its upload rating
  }
}

/** After a send that got no verdict: shorten the marker to this try's backoff. */
async function retrySendLater(level: number, blobKey: string): Promise<void> {
  try {
    const redis = getCacheRedis();
    const triesKey = sendTriesKey(level, blobKey);
    const reply = await redis
      .multi()
      .set(triesKey, '0', { NX: true, EX: SENT_TTL_SECONDS })
      .incrBy(triesKey, 1)
      .exec();
    const tries = Number((reply as unknown[] | null)?.[1]);
    if (!Number.isFinite(tries) || tries < 1) return;
    const seconds = Math.min(
      NO_VERDICT_RETRY_SECONDS * 2 ** Math.min(tries - 1, 30),
      SENT_TTL_SECONDS
    );
    await redis.set(sentKey(level, blobKey), '1', { EX: seconds });
  } catch {
    // best-effort: the blob waits out the full marker on its upload rating
  }
}

/** Per pod: until when nothing is sent for any user, after the all-users limit refused a call. */
let globalPauseUntil = 0;

export interface RatingJobSummary {
  images: number;
  /** Keys never sent because they aren't images (see isRateableKey); not in `calls` or `fallbacks`. */
  skipped: number;
  /** Images whose sent marker an earlier job left: not sent again, and not in `calls`. */
  alreadySent: number;
  calls: number;
  /** Of `calls`, those that reached nothing (refused, rate-limited, unsigned): not counted as sends. */
  notSent: number;
  rated: number;
  fallbacks: number;
  rateLimited: number;
  deadlineHit: boolean;
  /** Images no call was started for. */
  unreached: number;
  ms: number;
}

/** Rate the images among `blobKeys` (all readable by the caller, none rated yet) within the deadline,
 *  storing each OK rating. An image whose call fails, is rate-limited or isn't reached stays unrated. */
export async function runRatingJob(
  caller: RatingCaller,
  blobKeys: string[],
  rate: typeof rateImage = rateImage,
  deadlineMs: number = DATASET_RATING_DEADLINE_MS
): Promise<RatingJobSummary> {
  const started = Date.now();
  const images = blobKeys.filter(isRateableKey);
  const deadline = started + deadlineMs;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), deadlineMs);
  let next = 0;
  let calls = 0;
  let notSent = 0;
  let alreadySent = 0;
  let rated = 0;
  let rateLimited = 0;
  let pausedUntil = 0;
  const worker = async () => {
    while (next < images.length && Date.now() < deadline && !abort.signal.aborted) {
      if (pausedUntil > Date.now()) {
        await new Promise((r) => setTimeout(r, Math.min(pausedUntil, deadline) - Date.now()));
        continue;
      }
      const key = images[next++]!;
      if (!(await claimSend(caller.matureLevel, key))) {
        alreadySent++;
        continue;
      }
      calls++;
      const result = await rate(caller, key, abort.signal);
      if (result.rating) {
        rated++;
        await writeRating(caller.matureLevel, key, result.rating);
        continue;
      }
      if (result.notSent) {
        notSent++;
        await releaseSend(caller.matureLevel, key);
      } else {
        await retrySendLater(caller.matureLevel, key);
      }
      if (result.limited) {
        rateLimited++;
        const retryAfterMs = result.retryAfterMs ?? 1000;
        pausedUntil = Math.max(pausedUntil, Date.now() + retryAfterMs);
        if (result.global)
          globalPauseUntil = Math.max(
            globalPauseUntil,
            Date.now() + Math.min(retryAfterMs, GLOBAL_PAUSE_MAX_MS)
          );
      }
    }
  };
  try {
    await Promise.all(
      Array.from({ length: Math.min(DATASET_RATING_CONCURRENCY, images.length) }, worker)
    );
  } finally {
    clearTimeout(timer);
  }
  return {
    images: blobKeys.length,
    skipped: blobKeys.length - images.length,
    alreadySent,
    calls,
    notSent,
    rated,
    fallbacks: images.length - rated,
    rateLimited,
    deadlineHit: next < images.length || abort.signal.aborted,
    unreached: images.length - next,
    ms: Date.now() - started,
  };
}

/** Whether nothing will rate this user's unrated images for a while: this pod stopped sending for every
 *  user after the all-users limit refused, or the user's sends for today are spent and no job of theirs
 *  is still sending on this pod (its claim counts toward the cap). A Redis failure answers false, so
 *  the poll reads as still rating. */
export async function ratingPaused(userId: number): Promise<boolean> {
  if (Date.now() < globalPauseUntil) return true;
  if (activeJobs.has(userId)) return false;
  try {
    const sent = await getCacheRedis().get(dailyKey('calls', userId));
    return Number(sent) >= DATASET_RATING_DAILY_CALLS;
  } catch {
    return false;
  }
}

interface WarmRequest {
  token: string;
  matureLevel: number;
  blobKeys: string[];
  cookie: string;
  deadlineMs: number;
  datasetRef?: string;
}

/** Per user per pod: the running job, whether it is the one rerun, and the latest request that came in
 *  while it ran. */
const activeJobs = new Map<number, { rerun: boolean; next?: WarmRequest }>();

/** Start rating a dataset's unrated images in the background, one job per user per pod at a time. A
 *  call while a job runs is kept (only the latest) and rated by ONE more job when it ends, so images
 *  uploaded mid-job are not skipped; a call during that rerun starts nothing, and the next look asks
 *  again. When no call is kept, a job that ran out of time after rating something, with images it
 *  never reached, is carried on by a continuation, up to DATASET_RATING_CONTINUATIONS_PER_HOUR; a call
 *  during a continuation is kept like one during a first job, and ends the chain. The allowances and
 *  limits apply to every job. Never throws. */
export function warmDatasetRating(
  token: string,
  userId: number,
  matureLevel: number,
  blobKeys: string[],
  cookie: string | null,
  deadlineMs: number = DATASET_RATING_DEADLINE_MS,
  datasetRef?: string
): void {
  // No session to call the main app with (the dev-login preview): nothing is rated.
  if (cookie === null || !blobKeys.some(isRateableKey)) return;
  if (Date.now() < globalPauseUntil) return;
  const request = { token, matureLevel, blobKeys, cookie, deadlineMs, datasetRef };
  const active = activeJobs.get(userId);
  if (active) {
    if (!active.rerun) active.next = request;
    return;
  }
  startJob(userId, request, false);
}

function startJob(
  userId: number,
  request: WarmRequest,
  rerun: boolean,
  continuation = false
): void {
  const { token, matureLevel, blobKeys, cookie, deadlineMs, datasetRef } = request;
  const images = blobKeys.filter(isRateableKey);
  // A continuation keeps a call that comes in while it runs, so newer images are not dropped.
  const entry: { rerun: boolean; next?: WarmRequest } = { rerun: rerun && !continuation };
  activeJobs.set(userId, entry);
  let carryOn = false;
  let toRate = images.length;
  // The caller sends only unrated keys; a continuation's keys may have been rated since.
  void (continuation ? withoutRatings(matureLevel, images) : Promise.resolve(images))
    .then((keys) => {
      toRate = keys.length;
      return unsentKeys(matureLevel, keys);
    })
    .then(async (unsent) => {
      // Allowance only for images that will be sent: one already sent never takes a slot.
      const { granted, key } = await claimAllowance('calls', userId, unsent.length);
      const summary = await runRatingJob(
        { client: orchestratorClient(token), cookie, matureLevel },
        unsent.slice(0, granted),
        rateImage,
        deadlineMs
      );
      // Images the job didn't reach, or whose call reached nothing, go back to today's allowance.
      await returnDaily(key, granted - summary.calls + summary.notSent);
      // Only a job that rated something: one that only failed or was refused would fail again.
      carryOn =
        !entry.rerun &&
        summary.unreached > 0 &&
        summary.rated > 0 &&
        !entry.next &&
        Date.now() >= globalPauseUntil &&
        (await claimContinuation(userId));
      void logToAxiom({
        name: 'training-studio-dataset-rating',
        type: 'info',
        message: 'dataset rating job',
        userId,
        images: blobKeys.length,
        skipped: blobKeys.length - images.length,
        calls: summary.calls,
        ms: summary.ms,
        // Not Axiom fields on this dataset, so they ride in payload.
        payload: {
          alreadySent: summary.alreadySent + toRate - unsent.length,
          alreadyRated: images.length - toRate,
          rerun,
          continuation,
          notSent: summary.notSent,
          rated: summary.rated,
          fallbacks: summary.fallbacks,
          rateLimited: summary.rateLimited,
          deadlineHit: summary.deadlineHit,
          overDailyCap: unsent.length - granted,
          ...(datasetRef ? { datasetRef } : {}),
        },
      });
    })
    .catch((err) => {
      void logToAxiom({
        name: 'training-studio-dataset-rating',
        type: 'error',
        message: 'dataset rating job failed',
        userId,
        error: safeError(err),
      });
    })
    .finally(() => {
      activeJobs.delete(userId);
      if (entry.next) startJob(userId, entry.next, true);
      else if (carryOn && Date.now() >= globalPauseUntil) startJob(userId, request, true, true);
    });
}

/** The submit's count under the v2 rating: counts only, and where Review's rating stood at Start. */
export function logSubmitMatureCount(
  userId: number,
  count: MatureCount,
  { datasetRef, rating }: { datasetRef?: string; rating?: SubmitRating } = {}
): void {
  void logToAxiom({
    name: 'training-studio-dataset-rating',
    type: 'info',
    message: 'submit mature count',
    userId,
    images: count.images,
    failed: count.failed,
    // Not Axiom fields on this dataset, so they ride in payload.
    payload: {
      mature: count.mature,
      rated: count.rated,
      unrated: count.unratedKeys.length,
      v2NotMatureUploadMature: count.v2NotMatureUploadMature,
      v2MatureUploadNotMature: count.v2MatureUploadNotMature,
      ...(datasetRef ? { datasetRef } : {}),
      ...(rating
        ? { reviewRating: rating.state, startNow: rating.startNow, reviewUnrated: rating.unrated }
        : {}),
    },
  });
}
