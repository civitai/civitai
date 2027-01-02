import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';

import { logToAxiom } from '~/server/logging/client';
import { fetchTimeoutSignal, withFetchTimeout } from '~/server/utils/fetch-timeout';
import { isAnimatedRaster } from '~/server/utils/image-animation';
import { isEdgeUrlPassthrough } from '~/shared/utils/edge-url-passthrough';
import { getImageUploadBackend, getImageUploadProbeBackend } from '~/utils/s3-utils';

/**
 * Measure an image that has ALREADY been uploaded to the image store, by reading
 * the object back and decoding its header.
 *
 * The browser-direct / CLI upload flow is: mint a presigned PUT (`/api/v1/image-upload`),
 * PUT the raw bytes, then tell the server what was uploaded. Everything in that
 * last step — width, height, MIME, byte size — is a CLIENT CLAIM about bytes the
 * server never looked at, so any server-side rule expressed over those fields is
 * only as strong as client honesty. This reads the bytes the client actually
 * stored and reports what they are.
 *
 * 🔴 A POINT-IN-TIME reading, not a durable property of the key. The presigned PUT
 * remains usable for its whole expiry window, so the object can be replaced after
 * this returns. Callers may record "these values were measured from real bytes",
 * never "these values describe the object".
 *
 * {@link StoredImageProbe.etag} is what lets a later consumer tell those two apart:
 * recorded alongside the measurement, it turns "true at probe time" into a claim
 * that can be RE-CHECKED at the point of use via {@link headStoredImage}, without
 * re-reading (or re-decoding) the bytes.
 */

export type StoredImageProbeReason =
  /** No object at that key (nothing was uploaded, or the upload failed). */
  | 'missing'
  /** The stored object is bigger than the caller's budget. */
  | 'too-large'
  /** Present, but not a decodable image (or zero-length). */
  | 'unreadable'
  /** The store itself could not be consulted — infrastructure, not the caller. */
  | 'store-unavailable';

export class StoredImageProbeError extends Error {
  readonly reason: StoredImageProbeReason;
  /** The object's true byte size, when the store reported it (set for `too-large`). */
  readonly sizeBytes?: number;

  constructor(
    reason: StoredImageProbeReason,
    message: string,
    options?: { cause?: unknown; sizeBytes?: number }
  ) {
    super(message, options);
    this.name = 'StoredImageProbeError';
    this.reason = reason;
    this.sizeBytes = options?.sizeBytes;
  }
}

export type StoredImageProbe = {
  /** Width as a viewer sees it — EXIF orientation applied. */
  width: number;
  /** Height as a viewer sees it — EXIF orientation applied. */
  height: number;
  /** Decoded container format, e.g. `png` / `jpeg` / `webp` / `gif`. */
  format: string;
  /** The object's true byte length in the store. */
  sizeBytes: number;
  /**
   * More than one frame: an animated WebP / GIF (sharp's `pages`) or an APNG (its
   * `acTL` chunk, which sharp does not report). See `isAnimatedRaster`.
   */
  animated: boolean;
  /**
   * The store's entity tag for the object these values were read from, or `null`
   * when the backend did not return one. An OPAQUE token — never parsed, only
   * compared for equality against a later {@link headStoredImage} of the same key.
   * `null` is "the store said nothing", NOT "no object": it can never be treated
   * as evidence of anything.
   */
  etag: string | null;
};

/**
 * Outcome of re-reading the entity tag of an already-measured key.
 *
 * 🔴 THREE states, mirroring `headObject` in `~/utils/s3-utils`. `absent` = the
 * bucket ANSWERED that the key is gone; `unknown` = the bucket could not be
 * consulted at all, or answered without an `ETag`. Only `present` carries a token
 * that may be compared; the other two mean "we do not know", and a caller must
 * not read them as either agreement or disagreement.
 */
export type StoredImageHead =
  | { status: 'present'; etag: string | null }
  | { status: 'absent' }
  | { status: 'unknown' };

/**
 * Timeout budget for the entity-tag re-read.
 *
 * 🔴 A BOUND IS NOT OPTIONAL HERE. `headStoredImage` sits inline on a user-facing
 * mutation, and "the store errors" and "the store never answers" are different
 * failures: the fail-open posture below only covers the first. An unbounded head
 * against a degraded backend does not fail open, it HANGS the request holding it —
 * strictly worse than the tampering this check exists to catch.
 *
 * Same budget, and the same reasoning, as the post-completion probe in
 * `~/pages/api/upload/complete.ts`; taken from there rather than picked afresh so
 * the two probes against this store cannot drift apart. `AbortSignal.timeout` is
 * constructed ONCE per `send()` and shared across the SDK's retries, so this is a
 * single WALL-CLOCK deadline for the whole operation, not a per-attempt budget —
 * and an aborted attempt is not retried at all, because `AbortError` is absent from
 * smithy's `TRANSIENT_ERROR_CODES`. The worst case is therefore this budget, not
 * this budget plus a backoff. An abort lands on `unknown`, i.e. the check could not
 * run.
 */
export const STORED_IMAGE_HEAD_TIMEOUT_MS = 5_000;

/**
 * Timeout budget for the ranged read in {@link probeStoredImage}.
 *
 * 🔴 THE SAME BOUNDED-VS-UNBOUNDED ARGUMENT AS ABOVE, AND IT APPLIES HARDER HERE.
 * (The wall-clock note above applies verbatim: one deadline for the whole
 * operation, no retry multiplication.) This read is on the
 * same user-facing mutation, and unlike the head it TRANSFERS BYTES, so it has two
 * ways to stall rather than one: no response, or a response whose body stops
 * arriving. Unbounded, either one holds a persist request open for as long as the
 * backend feels like it.
 *
 * 🔴 DELIBERATELY NOT {@link STORED_IMAGE_HEAD_TIMEOUT_MS}, and the difference is
 * the point rather than an oversight. 5s is a ROUND-TRIP budget for a request that
 * moves no bytes; this one moves up to `maxBytes + 1` — 4 MiB for listing media,
 * 40 MiB for block images. Note the transfer being bounded is SERVER→STORE, read
 * back after the author's own upload has already completed; the author's link is
 * not in this path, so what 5s would abort is a slow or distant STORE, not a slow
 * uploader. `measureUploadedImage` surfaces an aborted read
 * as "We couldn't read that upload back to check it". A hardening change that
 * invents a new rejection for images that are fine is not a hardening change.
 *
 * Taken from the sibling bounded transfer in
 * `~/server/services/blocks/block-image-upload.service` — the workflow-output blob
 * fetch, which streams under the same 40 MiB cap for the same block-media surface —
 * rather than picked afresh, so the two byte-moving bounds in this area cannot drift
 * apart the way a locally-chosen number would.
 *
 * What this buys is NOT a tight latency target; at 60s a stalled read is still a bad
 * request. It buys the difference between bounded and unbounded, which is the
 * difference between an eventual error and a request that never ends. An abort lands
 * in the generic catch below as `store-unavailable` — "we could not consult the
 * store", the caller's retryable branch — which is the correct class for it and the
 * exact counterpart of the head's `unknown`.
 */
export const STORED_IMAGE_READ_TIMEOUT_MS = 60_000;

/**
 * Cheap HeadObject re-read of the entity tag at `key`, for a consumer that holds a
 * tag recorded by {@link probeStoredImage} and needs to know whether the object is
 * STILL the one that was measured. No bytes are transferred and nothing is decoded.
 *
 * 🔴 Never throws, and never converts a failure into a verdict: an unreachable or
 * unconfigured store lands on `unknown`, which is the caller's cue that the check
 * could not run — not that it failed. A timeout is one of those failures, not a
 * separate outcome: an aborted head is indistinguishable from an unreachable one
 * as far as what we know about the object.
 *
 * `timeoutMs` exists so the abort path is testable in milliseconds rather than
 * seconds. Production callers pass nothing.
 */
export async function headStoredImage(
  key: string,
  { timeoutMs = STORED_IMAGE_HEAD_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<StoredImageHead> {
  try {
    const { s3, bucket } = await getImageUploadBackend();
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    return { status: 'present', etag: typeof head?.ETag === 'string' ? head.ETag : null };
  } catch (err) {
    return isNotFoundError(err) ? { status: 'absent' } : { status: 'unknown' };
  }
}

export type StoredImageStatus =
  | {
      status: 'present';
      size: number;
      lastModified: string | null;
      etag: { value: string; kind: 'md5' | 'other' } | null;
    }
  | { status: 'absent' }
  | { status: 'unknown'; reason: 'not-a-storage-key' | 'empty-file' | 'storage-unavailable' };

const isMissingKey = (e: unknown) => {
  const err = e as { name?: string; Code?: string };
  return err?.name === 'NoSuchKey' || err?.Code === 'NoSuchKey';
};

// A multipart upload's ETag is `<hex>-<parts>`, which is not a checksum of the content.
function parseEtag(raw: string | undefined) {
  const value = raw?.replace(/^"(.*)"$/, '$1');
  if (!value) return null;
  return { value, kind: /^[0-9a-f]{32}$/i.test(value) ? ('md5' as const) : ('other' as const) };
}

/**
 * Whether the image store holds a current object under `Image.url`. Never throws. `absent` only when
 * the store names the key as missing: a HEAD has no error body, so its 404 is also what a wrong
 * bucket returns, and a one-byte read tells the two apart.
 */
export async function getStoredImageStatus(
  url: string,
  { timeoutMs = STORED_IMAGE_HEAD_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<StoredImageStatus> {
  if (isEdgeUrlPassthrough(url)) return { status: 'unknown', reason: 'not-a-storage-key' };
  const unavailable = { status: 'unknown', reason: 'storage-unavailable' } as const;
  try {
    const { s3, bucket } = await getImageUploadProbeBackend();
    const object = { Bucket: bucket, Key: url };
    try {
      const head = await s3.send(new HeadObjectCommand(object), {
        abortSignal: fetchTimeoutSignal(timeoutMs),
      });
      if (head.ContentLength === undefined) return unavailable;
      if (head.ContentLength === 0) return { status: 'unknown', reason: 'empty-file' };
      return {
        status: 'present',
        size: head.ContentLength,
        lastModified: head.LastModified?.toISOString() ?? null,
        etag: parseEtag(head.ETag),
      };
    } catch (e) {
      if (!isNotFoundError(e)) return unavailable;
    }
    const abort = new AbortController();
    try {
      await s3.send(new GetObjectCommand({ ...object, Range: 'bytes=0-0' }), {
        abortSignal: withFetchTimeout(timeoutMs, abort.signal),
      });
      return unavailable;
    } catch (e) {
      return isMissingKey(e) ? { status: 'absent' } : unavailable;
    } finally {
      abort.abort();
    }
  } catch {
    return unavailable;
  }
}

export function isNotFoundError(e: unknown) {
  const err = e as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    err?.name === 'NoSuchKey' ||
    err?.name === 'NotFound' ||
    err?.Code === 'NoSuchKey' ||
    err?.$metadata?.httpStatusCode === 404
  );
}

/** A zero-length object answers a `bytes=0-N` read with 416, not with 0 bytes. */
export function isRangeNotSatisfiableError(e: unknown) {
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err?.name === 'InvalidRange' || err?.$metadata?.httpStatusCode === 416;
}

/** `bytes 0-16383/16384` → 16384. Falls back to what we actually read. */
export function parseTotalSize(contentRange: string | undefined, readBytes: number): number {
  const total = contentRange?.split('/')[1];
  const parsed = total != null ? Number(total) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : readBytes;
}

/**
 * Read back the object at `key` in the image-upload store and decode its header.
 *
 * The read is a single ranged GET of `maxBytes + 1`, so an oversize object costs
 * one bounded request rather than a full download: the `Content-Range` total is
 * the object's real size, and anything at or under the budget arrives whole.
 * Throws {@link StoredImageProbeError} — callers map `reason` to their own
 * client-facing error (`store-unavailable` is the only one that is not the
 * caller's fault).
 *
 * BOUNDED by {@link STORED_IMAGE_READ_TIMEOUT_MS}; see that constant for why the
 * budget is its own and not the head's. One signal covers the whole read — the
 * response AND the body being streamed off it — because the SDK aborts the
 * underlying request, so a body that stops arriving errors instead of idling.
 *
 * `timeoutMs` exists so the abort path is testable in milliseconds rather than
 * minutes. Production callers pass nothing.
 */
export async function probeStoredImage(
  key: string,
  opts: { maxBytes: number; timeoutMs?: number }
): Promise<StoredImageProbe> {
  return (await probeStoredImageWithBytes(key, opts)).probe;
}

/**
 * The ranged read under {@link probeStoredImageWithBytes}, without the decode: up to the first
 * `maxBytes + 1` bytes of the object at `key`, its true total size (`Content-Range`), and its
 * entity tag. Does NOT reject an object over `maxBytes` — a caller that only needs a prefix (a
 * container sniff) reads a small one and judges `sizeBytes` itself. Same timeout, same error
 * mapping (`missing` / `unreadable` / `store-unavailable`) as the probe.
 */
export async function readStoredObjectPrefix(
  key: string,
  { maxBytes, timeoutMs = STORED_IMAGE_READ_TIMEOUT_MS }: { maxBytes: number; timeoutMs?: number }
): Promise<{ bytes: Buffer; sizeBytes: number; etag: string | null }> {
  let bytes: Buffer;
  let sizeBytes: number;
  let etag: string | null;
  try {
    const { s3, bucket } = await getImageUploadBackend();
    const object = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${maxBytes}` }),
      { abortSignal: AbortSignal.timeout(timeoutMs) }
    );
    if (!object.Body) throw new StoredImageProbeError('unreadable', 'stored image has no body');
    bytes = Buffer.from(await object.Body.transformToByteArray());
    sizeBytes = parseTotalSize(object.ContentRange, bytes.byteLength);
    // A ranged GET still reports the WHOLE object's entity tag, so this costs no
    // extra request: it identifies the very bytes the measurement below is taken
    // from, which is exactly what a later re-check needs.
    etag = typeof object.ETag === 'string' ? object.ETag : null;
  } catch (err) {
    if (err instanceof StoredImageProbeError) throw err;
    if (isNotFoundError(err)) {
      throw new StoredImageProbeError('missing', 'stored image not found', { cause: err });
    }
    if (isRangeNotSatisfiableError(err)) {
      throw new StoredImageProbeError('unreadable', 'stored image is empty', { cause: err });
    }
    // `store-unavailable` is the only reason that is OUR fault, and the shapes it
    // collapses (missing credentials, bad endpoint, 5xx, a rejected Range) are
    // indistinguishable to the caller — so it is the one that has to be logged.
    logToAxiom({
      name: 'stored-image-probe',
      type: 'error',
      reason: 'store-unavailable',
      message: err instanceof Error ? err.message : String(err),
      errorName: err instanceof Error ? err.name : undefined,
      statusCode: (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode,
    });
    throw new StoredImageProbeError('store-unavailable', 'could not read the stored image', {
      cause: err,
    });
  }

  return { bytes, sizeBytes, etag };
}

/**
 * {@link probeStoredImage}, also returning the bytes the measurement was decoded from, for a
 * caller that must read something else out of the SAME object (e.g. embedded generation
 * metadata) without a second read that could see different bytes.
 */
export async function probeStoredImageWithBytes(
  key: string,
  { maxBytes, timeoutMs = STORED_IMAGE_READ_TIMEOUT_MS }: { maxBytes: number; timeoutMs?: number }
): Promise<{ probe: StoredImageProbe; bytes: Buffer }> {
  const { bytes, sizeBytes, etag } = await readStoredObjectPrefix(key, { maxBytes, timeoutMs });

  if (sizeBytes > maxBytes) {
    throw new StoredImageProbeError(
      'too-large',
      `stored image is ${sizeBytes} bytes (max ${maxBytes})`,
      { sizeBytes }
    );
  }
  if (bytes.byteLength === 0)
    throw new StoredImageProbeError('unreadable', 'stored image is empty');
  const { default: sharp } = await import('sharp');
  let width: number | undefined;
  let height: number | undefined;
  let format: string | undefined;
  let orientation: number | undefined;
  let pages: number | undefined;
  try {
    ({ width, height, format, orientation, pages } = await sharp(bytes).metadata());
  } catch (err) {
    throw new StoredImageProbeError('unreadable', 'stored image could not be decoded', {
      cause: err,
    });
  }
  if (!format || !width || !height || width <= 0 || height <= 0) {
    throw new StoredImageProbeError('unreadable', 'stored image has no readable dimensions');
  }

  // EXIF orientations 5-8 are quarter turns: the stored raster is transposed
  // relative to what every renderer shows, and the rules we measure against are
  // about the displayed image.
  const quarterTurned = orientation != null && orientation >= 5 && orientation <= 8;

  return {
    probe: {
      width: quarterTurned ? height : width,
      height: quarterTurned ? width : height,
      format,
      sizeBytes,
      animated: isAnimatedRaster({ format, pages }, bytes),
      etag,
    },
    bytes,
  };
}
