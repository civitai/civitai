import { GetObjectCommand } from '@aws-sdk/client-s3';
import { dbRead, dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { registerCounterWithLabels, registerHistogram } from '~/server/prom/client';
import type { RedisKeyTemplateCache } from '~/server/redis/client';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { sniffImageFormat } from '~/shared/utils/image-magic-bytes';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { getImageUploadProbeBackend } from '~/utils/s3-utils';

/**
 * Reads the first bytes of client-uploaded objects where their keys are put to use, and records
 * whether they are an image or a video. Log only: it never refuses and never throws.
 */

export type UploadBytesOutcome =
  | 'passed'
  | 'mismatched'
  | 'other_container'
  | 'missing'
  | 'unavailable'
  | 'skipped_row'
  | 'skipped_seen'
  | 'skipped_over_cap'
  | 'skipped_transaction';

export const UPLOAD_BYTES_PREFIX = 64 * 1024;
/** One deadline shared by every read of one call. */
export const UPLOAD_BYTES_DEADLINE_MS = 1_500;
const CONCURRENCY = 4;
/** Bounds the reads one call makes. */
const MAX_READS = 16;
/**
 * A passed key usually gets its Image row within minutes, and the row skip covers it from then, so
 * its marker is kept short to bound Redis memory. The others are kept a day.
 */
const markerTtlSeconds = (outcome: UploadBytesOutcome) =>
  outcome === 'passed' ? 60 * 60 : 24 * 60 * 60;
const MARKER_DEADLINE_MS = 300;
const MEMO_TTL_MS = 10 * 60 * 1000;
const MEMO_MAX = 5_000;

const outcomeCounter = registerCounterWithLabels({
  name: 'upload_bytes_check_total',
  help: 'Upload keys checked at use, by call site and outcome.',
  labelNames: ['site', 'outcome'] as const,
});

const durationHistogram = registerHistogram({
  name: 'upload_bytes_check_duration_seconds',
  help: 'Wall time of one upload bytes check call, by call site.',
  labelNames: ['site'] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 1.5, 2.5],
});

const markerKey = (key: string) =>
  `${REDIS_KEYS.SYSTEM.UPLOAD_BYTES_CHECKED}:${key}` as RedisKeyTemplateCache;

/** Keys this process checked recently, so the two checks one save runs read the store once. */
const recent = new Map<string, number>();

/** Claimed before the read, so a key whose read failed is also skipped here until the memo expires. */
function claimRecent(key: string, now: number) {
  const at = recent.get(key);
  if (at !== undefined && now - at < MEMO_TTL_MS) return false;
  recent.delete(key);
  recent.set(key, now);
  // A Map iterates in insertion order, so the first entry is the oldest.
  while (recent.size > MEMO_MAX) recent.delete(recent.keys().next().value as string);
  return true;
}

/** For tests only. */
export function resetUploadBytesCheckMemo() {
  recent.clear();
}

const MP4_BRANDS = new Set(['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const EBML = [0x1a, 0x45, 0xdf, 0xa3];

export type UploadPrefixKind =
  | { kind: 'image' | 'video'; format: string }
  | { kind: 'other_container'; format: string }
  | { kind: 'mismatch' };

/** What the first bytes of an upload are: an allowed image or video, another ISO-BMFF file, or neither. */
export function classifyUploadPrefix(bytes: Uint8Array): UploadPrefixKind {
  const image = sniffImageFormat(bytes, {
    formats: ['png', 'jpeg', 'gif', 'webp'],
    pngSignature: 'full',
  });
  if (image) return { kind: 'image', format: image };
  if (bytes.length >= 4 && EBML.every((b, i) => bytes[i] === b))
    return { kind: 'video', format: 'webm' };
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    if (AVIF_BRANDS.has(brand)) return { kind: 'image', format: 'avif' };
    if (MP4_BRANDS.has(brand)) return { kind: 'video', format: 'mp4' };
    return { kind: 'other_container', format: brand };
  }
  return { kind: 'mismatch' };
}

const ascii = (b: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...b.subarray(from, to));

export type UploadBytesCheckArgs = {
  /** Upload keys (`keysIn` of the client urls). */
  keys: string[];
  /** The call site, for the log and the metric. */
  site: string;
  /** The media type the caller says the upload is, when it has one. */
  claimedType?: string;
  /** The client the caller's own check runs on. Anything but `dbWrite` is a transaction: nothing is read. */
  db?: unknown;
  /** For tests. */
  deadlineMs?: number;
};

export type UploadBytesCheckResult = { key: string; outcome: UploadBytesOutcome };

/** Starts {@link checkUploadBytes} without waiting for it. */
export function startUploadBytesCheck(args: UploadBytesCheckArgs) {
  checkUploadBytes(args).catch(() => undefined);
}

/** Checks the first bytes of each key's object and logs any that are not an image or video. Never throws. */
export async function checkUploadBytes({
  keys,
  site,
  claimedType,
  db,
  deadlineMs = UPLOAD_BYTES_DEADLINE_MS,
}: UploadBytesCheckArgs): Promise<UploadBytesCheckResult[]> {
  try {
    if (await isFlipt(FLIPT_FEATURE_FLAGS.UPLOAD_BYTES_CHECK_OFF)) return [];
  } catch {
    // Flipt unreadable: the check runs.
  }
  const unique = [...new Set(keys.map((k) => k.toLowerCase()))];
  if (!unique.length) return [];
  const results: UploadBytesCheckResult[] = [];
  const record = (key: string, outcome: UploadBytesOutcome) => {
    results.push({ key, outcome });
    outcomeCounter.inc({ site, outcome });
  };
  if (db !== undefined && db !== dbWrite) {
    for (const key of unique) record(key, 'skipped_transaction');
    return results;
  }

  const started = Date.now();
  try {
    const pending: string[] = [];
    for (const key of unique) {
      if (pending.length >= MAX_READS) record(key, 'skipped_over_cap');
      else if (claimRecent(key, started)) pending.push(key);
      else record(key, 'skipped_seen');
    }

    if (!pending.length) return results;

    let backend: Awaited<ReturnType<typeof getImageUploadProbeBackend>>;
    try {
      backend = await getImageUploadProbeBackend();
    } catch {
      // Not configured (as in tests and most dev setups): counted, not logged.
      for (const key of pending) record(key, 'unavailable');
      return results;
    }

    const seen = await markedKeys(pending);
    const rowed = await keysWithRows(pending.filter((k) => !seen.has(k)));
    const toRead: string[] = [];
    for (const key of pending) {
      if (seen.has(key)) record(key, 'skipped_seen');
      else if (rowed.has(key)) record(key, 'skipped_row');
      else toRead.push(key);
    }
    if (!toRead.length) return results;

    const signal = fetchTimeoutSignal(deadlineMs);
    const queue = [...toRead];
    const worker = async () => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        const read = await readPrefix(backend, key, signal);
        if (read.status === 'missing') record(key, 'missing');
        else if (read.status === 'unavailable') {
          record(key, 'unavailable');
          logUnavailable(site, [key], read.error);
        } else {
          const kind = classifyUploadPrefix(read.bytes);
          const outcome: UploadBytesOutcome =
            kind.kind === 'image' || kind.kind === 'video'
              ? 'passed'
              : kind.kind === 'other_container'
              ? 'other_container'
              : 'mismatched';
          record(key, outcome);
          if (outcome !== 'passed')
            logToAxiom({
              type: 'warning',
              name: 'upload-bytes-check',
              message: 'Upload bytes are not an image or video',
              payload: {
                outcome,
                site,
                key,
                claimedType,
                brand: kind.kind === 'other_container' ? kind.format : undefined,
                sizeBytes: read.sizeBytes,
                etag: read.etag,
                head: Buffer.from(read.bytes.subarray(0, 16)).toString('hex'),
              },
            });
          await mark(key, outcome, read.etag);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toRead.length) }, worker));
    return results;
  } catch (err) {
    logUnavailable(site, unique, err);
    return results;
  } finally {
    durationHistogram.observe({ site }, (Date.now() - started) / 1000);
  }
}

type PrefixRead =
  | { status: 'read'; bytes: Uint8Array; sizeBytes: number | null; etag: string | null }
  | { status: 'missing' }
  | { status: 'unavailable'; error: unknown };

async function readPrefix(
  { s3, bucket }: Awaited<ReturnType<typeof getImageUploadProbeBackend>>,
  key: string,
  signal: AbortSignal | undefined
): Promise<PrefixRead> {
  if (signal?.aborted) return { status: 'unavailable', error: signal.reason };
  try {
    const object = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: `bytes=0-${UPLOAD_BYTES_PREFIX - 1}`,
      }),
      { abortSignal: signal }
    );
    const bytes = object.Body ? await object.Body.transformToByteArray() : new Uint8Array();
    const total = Number(object.ContentRange?.split('/')[1]);
    return {
      status: 'read',
      bytes,
      sizeBytes: Number.isFinite(total) ? total : null,
      etag: typeof object.ETag === 'string' ? object.ETag : null,
    };
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    const status = e?.$metadata?.httpStatusCode;
    if (e?.name === 'NoSuchKey' || e?.name === 'NotFound' || status === 404)
      return { status: 'missing' };
    // A zero-length object answers a ranged read with 416.
    if (e?.name === 'InvalidRange' || status === 416)
      return { status: 'read', bytes: new Uint8Array(), sizeBytes: 0, etag: null };
    return { status: 'unavailable', error: err };
  }
}

function withDeadline<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function markedKeys(keys: string[]) {
  if (!keys.length) return new Set<string>();
  try {
    const values = await withDeadline(redis.mGet(keys.map(markerKey)), MARKER_DEADLINE_MS);
    return new Set(keys.filter((_, i) => values?.[i] != null));
  } catch {
    return new Set<string>();
  }
}

async function keysWithRows(keys: string[]) {
  if (!keys.length) return new Set<string>();
  try {
    const rows = await dbRead.$queryRaw<{ url: string }[]>`
      SELECT url FROM "Image" WHERE url = ANY(${keys}::text[])
    `;
    return new Set((rows ?? []).map((r) => r.url));
  } catch {
    return new Set<string>();
  }
}

/** Kept small: the verdict and the etag it was read under, for a later recheck. */
async function mark(key: string, outcome: UploadBytesOutcome, etag: string | null) {
  try {
    await withDeadline(
      redis.set(markerKey(key), `${outcome}:${etag ?? ''}`, { EX: markerTtlSeconds(outcome) }),
      MARKER_DEADLINE_MS
    );
  } catch {
    // The next save checks the key again.
  }
}

function logUnavailable(site: string, keys: string[], err: unknown) {
  logToAxiom({
    type: 'info',
    name: 'upload-bytes-check',
    message: 'Upload bytes could not be read',
    payload: {
      outcome: 'unavailable',
      site,
      keys: keys.join(','),
      error: err instanceof Error ? err.message : String(err),
    },
  });
}
