/**
 * Tensor-metadata full-analysis read path with an in-process decoded-object LRU.
 *
 * BACKGROUND (the regression this guards against)
 * -----------------------------------------------
 * civitai #2500 caches the FULL parsed tensor analysis (`ModelTensorAnalysis`, incl.
 * the ~335 KB `tensors[]` array) in `redis.packed` so the `/api/v1/model-files/[id]/
 * tensor-metadata` accordion panel can render the tensor list. #2649 then made that
 * full-blob cache brotli-COMPRESSED at rest to reclaim ~80 GiB on next-redis-cluster.
 *
 * The compress win is real, but it moved cost onto the HOT read path on the shared
 * single-threaded `api-primary` event loop: every full read now does an async
 * brotli-DECOMPRESS (libuv threadpool) PLUS a SYNCHRONOUS msgpack `unpack()` of the
 * decompressed ~335 KB buffer into a big JS object — and that synchronous decode runs
 * ON the main event loop, on every accordion-open model-page view. For a popular model
 * many viewers hit the same file id, so the SAME decode is repeated per request and
 * concentrates into the api-primary 504 "waves" (see the cluster handoff
 * `dp_prod_api_primary_504_waves_readiness_cascade_2026_06_21`).
 *
 * THE FIX (this module)
 * ---------------------
 * A bounded in-process LRU of the already-DECODED `ModelTensorAnalysis`, keyed by file
 * id. An LRU HIT returns the parsed object with ZERO redis read, ZERO brotli decompress
 * and ZERO msgpack decode — so a popular model is decoded at most once per pod (until
 * eviction) instead of once per request. This keeps #2649's redis memory win intact
 * (the blob stays compressed+split in redis; this LRU only removes the REPEATED
 * hot-path decode) and is the relief-bearing change for the 504 waves.
 *
 * The LRU is bounded BOTH by item count AND by an approximate byte size so a burst of
 * distinct popular checkpoints can never grow the resident set without limit. On a
 * cache miss the underlying redis `fetchThroughCache` is still single-flighted (its own
 * per-pod in-flight map + distributed lock), so concurrent misses do not stampede the
 * origin parse.
 */

import { Prisma } from '@prisma/client';
import { LRUCache } from 'lru-cache';
import { dbWrite } from '~/server/db/client';
import { cacheHitCounter, cacheMissCounter } from '~/server/prom/client';
import type { ModelTensorAnalysis, ModelTensorSummary } from '~/utils/model-tensor-metadata';
import {
  CHECKPOINT_WEIGHT_FILE_TYPES,
  STANDALONE_WEIGHT_FILE_TYPES,
  SUMMARISED_MODEL_TYPES,
} from '~/utils/model-tensor-metadata';

// Readers ignore a row stored under another version. Bumping it also means setting the column back
// to NULL and resetting the backfill cursor (see the fill job), which reads only NULL rows.
const TENSOR_SUMMARY_VERSION = 1;

/**
 * Why a file has no summary. A file still being read, or whose read the host or network failed, is
 * `retryable`: the fill job reads it again after `retryAt`, until `attempts` runs out and it is
 * stored as `hostFailed`. A plain `{ error }` is a file that itself can't be read.
 */
export type TensorSummaryFailure =
  | { error: string; hostFailed?: true }
  | { error: string; retryable: true; attempts: number; retryAt: string; postponements?: number };

/** What the fill wrote: the header's summary, or why the file has none. */
export type StoredTensorSummary = { version: number } & (ModelTensorSummary | TensorSummaryFailure);

function isCurrentTensorSummary(stored: unknown): stored is StoredTensorSummary {
  return (
    typeof stored === 'object' &&
    stored !== null &&
    'version' in stored &&
    stored.version === TENSOR_SUMMARY_VERSION
  );
}

/** The summary on `ModelFile.tensorSummary`; null when the file hasn't been read or couldn't be. */
export function readStoredTensorSummary(stored: unknown): ModelTensorSummary | null {
  if (!isCurrentTensorSummary(stored) || 'error' in stored) return null;
  const { version: _version, ...summary } = stored;
  return summary;
}

/** A retry marker: the file is waiting to be read again. */
export type RetryMarker = Extract<TensorSummaryFailure, { retryable: true }> & { version: number };

function isRetryMarker(stored: StoredTensorSummary): stored is RetryMarker {
  return 'retryable' in stored;
}

export function readRetryMarker(stored: unknown): RetryMarker | null {
  return isCurrentTensorSummary(stored) && isRetryMarker(stored) ? stored : null;
}

/** The file itself was found unreadable, not just its host down at the time. */
export function isUnreadableTensorSummary(stored: unknown) {
  return (
    isCurrentTensorSummary(stored) &&
    'error' in stored &&
    !('retryable' in stored) &&
    !('hostFailed' in stored)
  );
}

/**
 * Writes only over `replacing` (NULL by default) and only while the file is still on the scan that
 * was read, so a second writer changes nothing, a file reset or rescanned mid-read keeps its state,
 * and a deleted file is skipped. Returns what it stored, or null when the guard skipped the write.
 */
export async function storeTensorSummary(
  file: { id: number; scannedAt: Date | null },
  result: ModelTensorSummary | TensorSummaryFailure,
  replacing: StoredTensorSummary | null = null
): Promise<StoredTensorSummary | null> {
  const stored: StoredTensorSummary = { ...result, version: TENSOR_SUMMARY_VERSION };
  const { count } = await dbWrite.modelFile.updateMany({
    where: {
      id: file.id,
      scannedAt: file.scannedAt,
      tensorSummary: { equals: replacing ?? Prisma.DbNull },
    },
    data: { tensorSummary: stored },
  });
  return count ? stored : null;
}

/** Takes a retry marker off a file no longer in scope, so the fill job stops selecting it. */
export async function clearRetryMarker(file: { id: number }, marker: StoredTensorSummary) {
  await dbWrite.modelFile.updateMany({
    where: { id: file.id, tensorSummary: { equals: marker } },
    data: { tensorSummary: Prisma.DbNull },
  });
}

/**
 * Marks the scanned files in scope, of these files or this model, that have no summary yet as due
 * for the fill job, which reads them on its next run: after a relabel or a model's type change
 * brings files into scope without a rescan.
 */
export async function queueTensorSummaryReads(scope: { fileIds: number[] } | { modelId: number }) {
  const due: StoredTensorSummary = {
    error: 'not read yet',
    retryable: true,
    attempts: 0,
    retryAt: new Date().toISOString(),
    version: TENSOR_SUMMARY_VERSION,
  };
  await dbWrite.modelFile.updateMany({
    where: {
      ...('fileIds' in scope
        ? { id: { in: scope.fileIds } }
        : { modelVersion: { modelId: scope.modelId } }),
      tensorSummary: { equals: Prisma.DbNull },
      scannedAt: { not: null },
      OR: [
        { type: { in: STANDALONE_WEIGHT_FILE_TYPES } },
        {
          type: { in: [...CHECKPOINT_WEIGHT_FILE_TYPES] },
          modelVersion: { model: { type: { in: SUMMARISED_MODEL_TYPES } } },
        },
      ],
    },
    data: { tensorSummary: due },
  });
}

const CACHE_NAME = 'tensor-metadata-full';

// Item-count cap: a small set of "hot" checkpoints is what drives the repeated decode,
// so a modest count is plenty. Tunable via env without a redeploy of intent.
const MAX_ITEMS = Number(process.env.TENSOR_METADATA_LRU_MAX_ITEMS ?? 64);

// Byte cap (approximate, on the decoded object) so a burst of large distinct models
// cannot grow the resident set unbounded. Default ~256 MiB of decoded analyses.
const MAX_SIZE_BYTES = Number(process.env.TENSOR_METADATA_LRU_MAX_SIZE_BYTES ?? 256 * 1024 * 1024);

// Optional TTL (ms). 0 = no time-based eviction (the data is immutable by file content,
// so we rely on LRU + byte/count caps rather than time). Tunable via env.
const TTL_MS = Number(process.env.TENSOR_METADATA_LRU_TTL_MS ?? 0);

/**
 * Approximate the in-memory footprint of a decoded analysis. We deliberately avoid
 * JSON.stringify (that would itself walk + materialize the whole 335 KB+ object on the
 * hot path, defeating the purpose). Instead estimate from the tensor count: each
 * `ModelTensorInfo` is a small object with a name string + a short shape array. We use a
 * deliberately CONSERVATIVE ~640 B/tensor (V8 object overhead + a long dotted tensor-name
 * string + the shape array can run well past a naive 256 B), so the byte cap errs toward
 * evicting SOONER rather than under-counting and overshooting the cap. This is only a
 * heuristic, not exact — the authoritative hard bound on resident set is the ITEM-COUNT
 * cap (`MAX_ITEMS`); the byte cap is a secondary guard against a burst of huge models.
 */
function estimateAnalysisBytes(analysis: ModelTensorAnalysis): number {
  const tensorCount = analysis.tensors?.length ?? 0;
  const APPROX_BYTES_PER_TENSOR = 640;
  const BASE_BYTES = 4096;
  // never report 0 — lru-cache requires sizeCalculation > 0.
  return BASE_BYTES + tensorCount * APPROX_BYTES_PER_TENSOR;
}

// Always keep a definite count cap so the count-limit constructor overload is used
// (the ttl-limit overload would require `ttlAutopurge`). The byte cap and the optional
// TTL are spread in only when enabled, so `maxSize`+`sizeCalculation` always travel
// together and `ttl`+`ttlAutopurge` always travel together (lru-cache v11 invariants).
const decodedAnalysisLru = new LRUCache<number, ModelTensorAnalysis>({
  max: MAX_ITEMS > 0 ? MAX_ITEMS : 64,
  ...(MAX_SIZE_BYTES > 0
    ? { maxSize: MAX_SIZE_BYTES, sizeCalculation: estimateAnalysisBytes }
    : {}),
  ...(TTL_MS > 0 ? { ttl: TTL_MS, ttlAutopurge: false } : {}),
});

// Per-id in-flight decode promises. The LRU only caches RESOLVED objects, so without
// this a burst of concurrent misses for the SAME cold id (e.g. a popular model right
// after a deploy or an eviction, before the first `.set` lands) would each run the full
// decompress+decode — the exact cost we're removing, just confined to the warm-up window.
// Coalescing concurrent misses onto ONE shared promise closes that residual cold-burst.
// (The redis `fetchThroughCache` single-flight only dedups the ORIGIN PARSE on a redis
// MISS — it does NOT dedup the decompress+decode of a redis HIT, which is the wave cost.)
const inFlightDecodes = new Map<number, Promise<ModelTensorAnalysis>>();

/**
 * Return the full decoded tensor analysis for a file id, served from the in-process
 * LRU when warm. On a miss, `fetchDecoded` is invoked (the redis-backed compressed
 * `fetchThroughCache` path), the result is stored, and returned. Concurrent misses for
 * the same id share a single in-flight decode (no thundering herd while cold).
 *
 * @param fileId        model file id (the cache key)
 * @param fetchDecoded  miss handler that produces the decoded analysis (redis-backed)
 */
export async function getFullTensorAnalysisCached(
  fileId: number,
  fetchDecoded: () => Promise<ModelTensorAnalysis>
): Promise<ModelTensorAnalysis> {
  const cached = decodedAnalysisLru.get(fileId);
  if (cached !== undefined) {
    cacheHitCounter.inc({ cache_name: CACHE_NAME, cache_type: 'lruCache' });
    return cached;
  }

  // Join an in-flight decode for this id if one exists (counts as a hit — it avoids a
  // second decode). Only the request that STARTS the decode is counted as a miss.
  const pending = inFlightDecodes.get(fileId);
  if (pending) {
    cacheHitCounter.inc({ cache_name: CACHE_NAME, cache_type: 'lruCache' });
    return pending;
  }

  cacheMissCounter.inc({ cache_name: CACHE_NAME, cache_type: 'lruCache' });
  const decodePromise = (async () => {
    // `.set` only on SUCCESS; on throw nothing is cached. `finally` always clears the
    // in-flight entry so a rejected decode does not wedge future reads.
    const analysis = await fetchDecoded();
    decodedAnalysisLru.set(fileId, analysis);
    return analysis;
  })().finally(() => {
    inFlightDecodes.delete(fileId);
  });
  inFlightDecodes.set(fileId, decodePromise);
  return decodePromise;
}

/**
 * Invalidate the in-process cache for a file id. No production caller today (tensor
 * metadata is immutable per file-content and has no redis bust path), but this is the
 * hook a future re-scan / parser-version change would call to force a re-decode without
 * waiting for LRU eviction or a pod restart. Clears both the cached object and any
 * in-flight decode.
 */
export function bustFullTensorAnalysis(fileId: number): void {
  decodedAnalysisLru.delete(fileId);
  inFlightDecodes.delete(fileId);
}

/** Test/maintenance helpers — not used on the request path. */
export const __tensorMetadataLruInternals = {
  clear: () => {
    decodedAnalysisLru.clear();
    inFlightDecodes.clear();
  },
  get size() {
    return decodedAnalysisLru.size;
  },
  get inFlightSize() {
    return inFlightDecodes.size;
  },
  has: (fileId: number) => decodedAnalysisLru.has(fileId),
  peek: (fileId: number) => decodedAnalysisLru.peek(fileId),
};
