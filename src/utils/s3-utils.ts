import { newS3Client, s3ClientTimeoutsOff } from '~/utils/s3-client-factory';
import type { GetObjectCommandInput, S3Client } from '@aws-sdk/client-s3';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';
import { dbWrite } from '~/server/db/client';
import { env } from '~/env/server';

import { logToAxiom } from '~/server/logging/client';
import { instrumentB2Client, recordB2PresignIssued } from '~/server/prom/b2-put.metrics';
import { registerMediaLocation } from '~/server/services/storage-resolver';
import { isUpstreamNetworkError } from '~/server/utils/errorHandling';
import { attachmentContentDisposition } from '~/utils/content-disposition';

const missingEnvs = (): string[] => {
  const keys = [];
  if (!env.S3_UPLOAD_KEY) keys.push('S3_UPLOAD_KEY');
  if (!env.S3_UPLOAD_SECRET) keys.push('S3_UPLOAD_SECRET');
  if (!env.S3_UPLOAD_ENDPOINT) keys.push('S3_UPLOAD_ENDPOINT');
  if (!env.S3_UPLOAD_BUCKET) keys.push('S3_UPLOAD_BUCKET');
  return keys;
};

export type UploadBackend = 'default' | 'b2';

// B2 bucket names — used to gate browser-direct presign issuance counting so the
// generic presign helpers (which also serve the R2 default backend) only bump
// `b2_presign_issued_total` when the target is actually B2.
const B2_BUCKET_NAMES: ReadonlySet<string> = new Set(
  [
    env.S3_UPLOAD_B2_BUCKET ?? 'civitai-modelfiles',
    env.S3_IMAGE_B2_BUCKET ?? 'civitai-media-uploads',
  ].filter((b): b is string => typeof b === 'string' && b.length > 0)
);

let _b2S3Client: S3Client | null = null;
// One client per process: the config is fixed env, and a client per call also meant a connection pool
// per call. S3_CLIENT_TIMEOUTS=off goes back to a fresh client per call (the full rollback).
export function getB2S3Client() {
  const accessKeyId = env.S3_UPLOAD_B2_ACCESS_KEY;
  const secretAccessKey = env.S3_UPLOAD_B2_SECRET_KEY;
  const endpoint = env.S3_UPLOAD_B2_ENDPOINT;
  if (!accessKeyId || !secretAccessKey || !endpoint) {
    throw new Error('B2 upload credentials not configured');
  }
  // Wrap with the additive B2 PUT-metrics middleware (counts server-side .send()s;
  // presigned uploads never hit this path). Behavior-neutral.
  const build = () =>
    instrumentB2Client(
      newS3Client({
        credentials: { accessKeyId, secretAccessKey },
        region: env.S3_UPLOAD_B2_REGION ?? 'us-west-004',
        endpoint,
        forcePathStyle: true,
      })
    );
  if (s3ClientTimeoutsOff()) return build();
  return (_b2S3Client ??= build());
}

export function getUploadS3Client(backend: UploadBackend = 'default') {
  if (backend === 'b2') return getB2S3Client();
  return getS3Client();
}

export function getUploadBucket(backend: UploadBackend = 'default') {
  if (backend === 'b2') return env.S3_UPLOAD_B2_BUCKET ?? 'civitai-modelfiles';
  return env.S3_UPLOAD_BUCKET;
}

/** Where model and training files are stored: B2 when it is configured. */
export function getModelUploadBackend(): UploadBackend {
  return env.S3_UPLOAD_B2_ENDPOINT ? 'b2' : 'default';
}

export type ImageUploadBackend = 'backblaze';

let _b2ImageS3Client: S3Client | null = null;
export function getB2ImageS3Client(): S3Client {
  if (!env.S3_IMAGE_B2_ACCESS_KEY || !env.S3_IMAGE_B2_SECRET_KEY || !env.S3_IMAGE_B2_ENDPOINT) {
    throw new Error('B2 image upload credentials not configured');
  }
  if (!_b2ImageS3Client) {
    // Additive B2 PUT-metrics middleware (server-side .send()s only). Behavior-neutral.
    _b2ImageS3Client = instrumentB2Client(
      newS3Client({
        credentials: {
          accessKeyId: env.S3_IMAGE_B2_ACCESS_KEY,
          secretAccessKey: env.S3_IMAGE_B2_SECRET_KEY,
        },
        region: env.S3_IMAGE_B2_REGION ?? 'us-west-004',
        endpoint: env.S3_IMAGE_B2_ENDPOINT,
        forcePathStyle: true,
      })
    );
  }
  return _b2ImageS3Client;
}

export async function getImageUploadBackend(): Promise<{
  s3: S3Client;
  bucket: string;
  backend: ImageUploadBackend;
}> {
  return {
    s3: getB2ImageS3Client(),
    bucket: env.S3_IMAGE_B2_BUCKET ?? 'civitai-media-uploads',
    backend: 'backblaze',
  };
}

/**
 * How many times the READ-ONLY probe client may attempt a request. ONE — i.e. no retries.
 *
 * 🔴 THIS IS THE ONLY THING THAT MAKES A PROBE'S WALL TIME BOUNDABLE. An `abortSignal`
 * bounds each network ATTEMPT but not the call: the SDK sleeps BETWEEN attempts on a plain,
 * non-abort-aware timer, so a deadline landing mid-backoff lets that sleep run to
 * completion (documented on {@link checkFileExists}; measured there — a 300 ms budget with a
 * ~5 s backoff in flight returned in ~4.7 s). With one attempt there is no between, so the
 * abort budget IS the call's budget.
 */
export const B2_IMAGE_PROBE_MAX_ATTEMPTS = 1;

let _b2ImageProbeS3Client: S3Client | null = null;
/**
 * A SEPARATE, retry-free B2 image client for read-only existence probes on user-facing
 * paths.
 *
 * 🔴 WHY NOT JUST SET `maxAttempts` ON {@link getB2ImageS3Client}: that client is SHARED by
 * the live upload-completion endpoints (`src/pages/api/upload/complete.ts`,
 * `src/pages/api/upload/abort.ts`), the announcement media check
 * (`src/server/jobs/announcement-media-check.ts`) and the server-side upload/delete paths.
 * Those WANT the SDK's retries (3 attempts) — a transient 500 there loses a user's bytes.
 * Taking retries away from all of them to bound a telemetry probe would be a production change
 * far wider than the probe. So the probe gets its own client and the shared factory above is
 * untouched.
 *
 * Same credentials, same region, same endpoint, same PUT-metrics wrapper — the ONLY
 * difference is `maxAttempts`. Anything else drifting between the two would mean the probe
 * is asking a different store than the one the key was minted into.
 */
export function getB2ImageProbeS3Client(): S3Client {
  if (!env.S3_IMAGE_B2_ACCESS_KEY || !env.S3_IMAGE_B2_SECRET_KEY || !env.S3_IMAGE_B2_ENDPOINT) {
    throw new Error('B2 image upload credentials not configured');
  }
  if (!_b2ImageProbeS3Client) {
    _b2ImageProbeS3Client = instrumentB2Client(
      newS3Client({
        credentials: {
          accessKeyId: env.S3_IMAGE_B2_ACCESS_KEY,
          secretAccessKey: env.S3_IMAGE_B2_SECRET_KEY,
        },
        region: env.S3_IMAGE_B2_REGION ?? 'us-west-004',
        endpoint: env.S3_IMAGE_B2_ENDPOINT,
        forcePathStyle: true,
        maxAttempts: B2_IMAGE_PROBE_MAX_ATTEMPTS,
      })
    );
  }
  return _b2ImageProbeS3Client;
}

/**
 * The image-upload backend, with the retry-free probe client in place of the shared one.
 *
 * The BUCKET is taken from {@link getImageUploadBackend} rather than re-read from `env`, so
 * a probe can never end up asking a different bucket than the one the upload path mints
 * keys into — the two cannot drift because there is only one expression.
 */
export async function getImageUploadProbeBackend(): Promise<{
  s3: S3Client;
  bucket: string;
  backend: ImageUploadBackend;
}> {
  const { bucket, backend } = await getImageUploadBackend();
  return { s3: getB2ImageProbeS3Client(), bucket, backend };
}

/**
 * Server-side: upload ALREADY-FETCHED image bytes into the SAME store the
 * browser-direct client upload path uses (the B2 image bucket resolved by
 * `getImageUploadBackend`, registered in storage-resolver) and return the UUID
 * key to store as `Image.url`.
 *
 * This is the server analogue of `/api/v1/image-upload` + the client's presigned
 * PUT (`useCFImageUpload`): the bytes land where the edge URL (`getEdgeUrl` →
 * `NEXT_PUBLIC_IMAGE_LOCATION`) and the image SCANNER actually read from, so a
 * subsequent `createImage({ url: key })` reaches `Scanned`.
 *
 * 🔴 DO NOT reach for Cloudflare Images (the removed `uploadBufferToCF`) to make a SCANNABLE
 * image. CF Images is a DIFFERENT store the edge URL + scanner never resolve — a
 * CF Images id used as `Image.url` yields an edge URL that 404s at scan time, so
 * the row goes terminally `ImageIngestionStatus.NotFound`. (That bug shipped in
 * the App Blocks OG-image auto-pull path.)
 */
export async function uploadImageBufferToStore(
  data: Uint8Array | Buffer,
  /** `signal` aborts the PUT (an AWS SDK `abortSignal`); absent, the call is unchanged. */
  opts?: { contentType?: string; signal?: AbortSignal }
): Promise<{ key: string; backend: ImageUploadBackend }> {
  const { s3, bucket, backend } = await getImageUploadBackend();
  const key = randomUUID();
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const put = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: bytes,
    ...(opts?.contentType ? { ContentType: opts.contentType } : {}),
  });
  await (opts?.signal ? s3.send(put, { abortSignal: opts.signal }) : s3.send(put));
  await registerStoredImage(key, backend, bytes.byteLength);
  return { key, backend };
}

/**
 * The step every server-side image store write ends with, whether the bytes arrived in one PUT
 * or as a multipart upload: register the uuid→backend mapping so the storage-resolver / edge
 * (and thus the scanner) can locate the object. Awaited (unlike the upload endpoint's
 * fire-and-forget) to close the register-vs-scan race — `registerMediaLocation` swallows its own
 * errors, so this can't throw.
 */
async function registerStoredImage(key: string, backend: ImageUploadBackend, bytes: number) {
  await registerMediaLocation(key, backend, bytes);
}

/**
 * Server-side multipart counterpart of {@link uploadImageBufferToStore}, for a caller that
 * receives the bytes in pieces (the chunked upload relay). Same backend, and the key is minted
 * HERE, never taken from the caller, for the same overwrite reason.
 */
export async function startImageMultipartToStore(opts?: { contentType?: string }) {
  const { s3, bucket } = await getImageUploadBackend();
  const key = randomUUID();
  const uploadId = await createMultipartUpload({ s3, bucket, key, mimeType: opts?.contentType });
  return { key, uploadId };
}

/** Upload one part of a {@link startImageMultipartToStore} session. Returns the part's ETag. */
export async function uploadImagePartToStore(args: {
  key: string;
  uploadId: string;
  partNumber: number;
  body: Uint8Array;
}) {
  const { s3, bucket } = await getImageUploadBackend();
  return uploadPart({ ...args, bucket, s3 });
}

/**
 * Finish a {@link startImageMultipartToStore} session and register it exactly as
 * {@link uploadImageBufferToStore} registers a single PUT, so the object is servable the same way.
 * `totalBytes` is the caller's verified sum of the part sizes, which is what the registry records.
 */
export async function completeImageMultipartToStore(args: {
  key: string;
  uploadId: string;
  parts: { ETag: string; PartNumber: number }[];
  totalBytes: number;
}): Promise<{ key: string; backend: ImageUploadBackend }> {
  const { s3, bucket, backend } = await getImageUploadBackend();
  await completeMultipartUpload(bucket, args.key, args.uploadId, args.parts, s3);
  await registerStoredImage(args.key, backend, args.totalBytes);
  return { key: args.key, backend };
}

export async function abortImageMultipartToStore(args: { key: string; uploadId: string }) {
  const { s3, bucket } = await getImageUploadBackend();
  await abortMultipartUpload(bucket, args.key, args.uploadId, s3);
}

/**
 * Server-side: the first bytes stored under an image key, read from the image upload bucket
 * directly rather than through the image CDN. Capped by a Range request, and read with the
 * retry-free probe client so SDK backoff cannot outlast `timeoutMs`.
 */
export async function readImageUploadObjectHead(
  key: string,
  { maxBytes, timeoutMs = 30_000 }: { maxBytes: number; timeoutMs?: number }
): Promise<Uint8Array> {
  const { s3, bucket } = await getImageUploadProbeBackend();
  const response = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${maxBytes - 1}` }),
    { abortSignal: AbortSignal.timeout(timeoutMs) }
  );
  if (!response.Body) throw new Error('image upload object has no body');
  return response.Body.transformToByteArray();
}

let _s3Client: S3Client | null = null;
export function getS3Client() {
  const missing = missingEnvs();
  if (missing.length > 0) throw new Error(`Next S3 Upload: Missing ENVs ${missing.join(', ')}`);

  const build = () =>
    newS3Client({
      credentials: {
        accessKeyId: env.S3_UPLOAD_KEY,
        secretAccessKey: env.S3_UPLOAD_SECRET,
      },
      region: env.S3_UPLOAD_REGION,
      endpoint: env.S3_UPLOAD_ENDPOINT,
    });
  if (s3ClientTimeoutsOff()) return build();
  return (_s3Client ??= build());
}

export async function getBucket() {
  return env.S3_UPLOAD_BUCKET;
}

export async function getPutUrl(key: string, s3: S3Client | null = null) {
  const bucket = await getBucket();
  return getCustomPutUrl(bucket, key, s3);
}

export async function getCustomPutUrl(
  bucket: string,
  key: string,
  s3: S3Client | null = null,
  /**
   * `expiresIn`: seconds, default UPLOAD_EXPIRATION. `contentType`: signed into the URL, so the
   * PUT must then send exactly this Content-Type.
   */
  opts?: { expiresIn?: number; contentType?: string }
) {
  if (!s3) s3 = getS3Client();
  const put = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    ...(opts?.contentType ? { ContentType: opts.contentType } : {}),
  });
  const url = await getSignedUrl(s3, put, {
    expiresIn: opts?.expiresIn ?? UPLOAD_EXPIRATION,
    // The presigner leaves Content-Type unsigned unless told to sign it.
    ...(opts?.contentType ? { signableHeaders: new Set(['content-type']) } : {}),
  });
  // Browser-direct B2 upload proxy: count issuance (the actual PUT is invisible pod-side).
  if (B2_BUCKET_NAMES.has(bucket)) recordB2PresignIssued(bucket);
  return { url, bucket, key };
}

export function deleteObject(bucket: string, key: string, s3: S3Client | null = null) {
  if (!s3) s3 = getS3Client();
  return s3.send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: key,
    })
  );
}

// https://docs.aws.amazon.com/AmazonS3/latest/userguide/example_s3_DeleteObjects_section.html
export function deleteManyObjects(
  bucket: string,
  keys: string[],
  s3: S3Client | null = null,
  options?: { abortSignal?: AbortSignal }
) {
  if (!s3) s3 = getS3Client();
  return s3.send(
    new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: {
        Objects: keys.map((key) => ({ Key: key })),
      },
    }),
    options
  );
}

/**
 * Allowlist of civitai-owned buckets that the cleanup helpers are permitted
 * to delete from. Defense-in-depth: `ModelFile.url` is user-supplied and the
 * schema only validates `z.url()`, so a malicious user could otherwise point
 * `url` at an arbitrary R2/B2 bucket reachable by our credentials and trick
 * the cleanup path into deleting it on next update/delete.
 *
 * Composed from:
 *   1. Configured-bucket env vars (filtered to defined values).
 *   2. Hardcoded legacy R2 bucket names that hold existing ModelFile rows but
 *      are no longer referenced by any env var (historical writes).
 *
 * NOTE: `env.S3_VAULT_BUCKET` is intentionally excluded. Vault objects share
 * keys with `VaultItem` rows and are deleted only by `deleteVaultItems`
 * (vault-item-deletion.ts), before the row that records them. The ModelFile
 * cleanup path has no business touching the vault bucket: `urlsSafeToDelete`
 * only checks ModelFile refcounts, so a user-planted ModelFile.url pointing at a
 * victim's vault object would pass the refcount check and orphan-delete the
 * victim's bytes.
 */
const MODEL_FILE_BUCKET_ALLOWLIST: ReadonlySet<string> = new Set(
  [
    env.S3_UPLOAD_BUCKET,
    env.S3_UPLOAD_B2_BUCKET,
    // Default fallback used by getUploadBucket when S3_UPLOAD_B2_BUCKET is unset.
    'civitai-modelfiles',
    // Legacy R2 buckets that still hold real ModelFile rows.
    'civitai-prod',
    'civitai-prod-settled',
    'civitai-delivery-worker-prod',
    'civitai-delivery-worker-prod-2023-05-01',
    'civitai-delivery-worker-prod-2023-10-01',
  ].filter((b): b is string => typeof b === 'string' && b.length > 0)
);

function isAllowedModelFileBucket(bucket: string | undefined): bucket is string {
  return !!bucket && MODEL_FILE_BUCKET_ALLOWLIST.has(bucket);
}

/** Every allowlisted model-file bucket, by the store that holds it. */
export function modelFileBucketsByStore(): { b2: string[]; default: string[] } {
  const b2 = [...new Set([getUploadBucket('b2'), 'civitai-modelfiles'])];
  return { b2, default: [...MODEL_FILE_BUCKET_ALLOWLIST].filter((b) => !b2.includes(b)) };
}

/**
 * Filter `urls` to those that NO live ModelFile row references.
 *
 * Why this exists: `ModelFile.url` is validated only as `z.url()` — any URL the
 * user submits is accepted. Without this check, a user can plant a row whose
 * `url` matches a victim's S3 object, then delete their own row to hijack the
 * delete. The bucket allowlist doesn't help here because both rows live in the
 * same allowlisted bucket.
 *
 * Reads from `dbWrite` (primary) — these helpers run after the destructive DB
 * op has committed, and we need post-commit consistency rather than a stale
 * replica view (which would over-skip and create orphans).
 *
 * `excludeId` lets a caller that KEEPS its own row (e.g. `purge-replaced-files`,
 * which only sets `dataPurged: true` rather than deleting the row) exclude that
 * row from the refcount check — otherwise the row always matches its own url
 * and the guard self-vetoes the delete forever.
 *
 * Exported for direct test coverage of the refcount guard (see
 * `src/utils/__tests__/s3-utils.refcount.test.ts`).
 */
export async function urlsSafeToDelete(
  urls: string[],
  excludeId?: number
): Promise<{ safe: string[]; skipped: number }> {
  const candidates = urls.filter((u): u is string => typeof u === 'string' && u.length > 0);
  if (candidates.length === 0) return { safe: [], skipped: 0 };
  const referenced = await dbWrite.modelFile.findMany({
    where: { url: { in: candidates }, ...(excludeId != null ? { id: { not: excludeId } } : {}) },
    select: { url: true, id: true },
  });
  if (referenced.length === 0) return { safe: candidates, skipped: 0 };
  const referencedSet = new Set<string>();
  for (const { url } of referenced) referencedSet.add(url);
  logToAxiom({
    type: 'warn',
    name: 'model-file-delete-s3-skipped-still-referenced',
    skippedCount: referencedSet.size,
    sample: referenced
      .slice(0, 10)
      .map(({ url, id }: { url: string; id: number }) => ({ url, refId: id })),
  });
  return {
    safe: candidates.filter((u) => !referencedSet.has(u)),
    skipped: referencedSet.size,
  };
}

/**
 * Why this reports an OUTCOME rather than returning void.
 *
 * Every early return below is a case where the object is STILL THERE: the refcount guard
 * declined, the bucket is not allowlisted, the url did not parse. A caller that treats "did not
 * throw" as "deleted" therefore records a deletion that did not happen — and for the two callers
 * that keep their row and set `dataPurged: true`, that writes a durable lie: the row leaves the
 * eligible set forever while the bytes remain. That is strictly worse than a thrown error, which
 * at least leaves the row to be retried.
 *
 * So a skip is reported, not silent. `deleted: false` is not an error and must not be logged as
 * one — `still-referenced` in particular is the guard working as designed.
 */
export type DeleteModelFileObjectOutcome =
  | { deleted: true }
  | {
      deleted: false;
      reason:
        | 'empty-url'
        | 'still-referenced'
        | 'bucket-not-allowed'
        | 'unparseable'
        | 'non-canonical-url'
        // 🔴 THE THREE BELOW ARE QUARANTINE REFUSALS AND THEY ALL MEAN THE SAME THING TO A
        // CALLER: THE OBJECT IS STILL THERE. They are separated because they need different
        // human responses — `not-configured` is an operator task, `copy-failed` is usually the
        // backend, `verify-failed` means the copy landed but did not match and is the one worth
        // waking up for. Collapsing them into one reason would be the same mistake
        // `bucket-not-allowed` was fixed for above: a refusal nobody can act on.
        | 'quarantine-not-configured'
        | 'quarantine-copy-failed'
        | 'quarantine-verify-failed';
    };

/**
 * The quarantine bucket for a backend, or `undefined` when none is configured.
 *
 * 🔴 ONLY `b2` HAS ONE TODAY, AND THE ASYMMETRY IS DELIBERATE RATHER THAN UNFINISHED. The
 * `default` (R2) backend returns `undefined`, so a caller that opts into quarantine for an R2
 * url is REFUSED rather than hard-deleted. That is the safe direction and it is the whole reason
 * this returns `undefined` instead of falling back to the source bucket: a fallback would delete
 * for real while the call site's code reads as if it quarantined.
 *
 * To extend to R2, add its bucket here — not a special case at a call site.
 */
export function getQuarantineBucket(backend: 'b2' | 'default'): string | undefined {
  if (backend === 'b2') return env.S3_UPLOAD_B2_QUARANTINE_BUCKET || undefined;
  return undefined;
}

/**
 * A client for the quarantine path, or `undefined` when one is not configured.
 *
 * 🔴 WHY THIS IS NOT `getB2S3Client()`, WHICH WOULD HAVE BEEN ONE LINE INSTEAD OF THIS BLOCK.
 * A server-side copy is a single call that reads from one bucket and writes to another, so ONE
 * credential has to be authorised for both. B2 pins a restricted application key to exactly one
 * bucket, so no bucket-scoped key can ever perform this copy — the copying credential is
 * necessarily account-wide.
 *
 * The upload credential is bucket-scoped, and it is used by every model-file upload, download and
 * presign in the application. Reusing it here is impossible; widening IT to account-wide to make
 * this work would broaden the hottest storage path in the product from one bucket to the whole
 * account, to enable a nightly cleanup job. So the wide credential is confined to this path
 * instead, and it is the only thing that uses it.
 *
 * 🔴 The whole quarantine sequence uses this one client — head source, copy, head copy, delete
 * source. Mixing clients mid-sequence would mean the delete ran under a different authorisation
 * than the copy it is predicated on, which is how a verified copy ends up paired with a delete
 * that was never actually permitted to be conditional on it.
 *
 * Endpoint and region are shared with the upload client deliberately: it is the same B2 account,
 * and a second copy of those values is a second thing to get wrong.
 */
export function getQuarantineS3Client(): S3Client | undefined {
  if (!env.S3_UPLOAD_B2_QUARANTINE_ACCESS_KEY || !env.S3_UPLOAD_B2_QUARANTINE_SECRET_KEY)
    return undefined;
  if (!env.S3_UPLOAD_B2_ENDPOINT) return undefined;
  // 🔴 INSTRUMENTED, LIKE `getB2S3Client()` — and this is not symmetry for its own sake.
  // `opForCommand` in the B2 PUT metrics middleware counts `CopyObjectCommand` explicitly, and a
  // copy is the ONE write this client exists to make. An uninstrumented client here would leave
  // the B2 write metrics blind to a capped batch of copies every night — the operation would be
  // the largest single source of B2 writes outside user uploads, and would appear in the counters
  // as nothing at all. The middleware self-guards and cannot throw into the operation.
  return instrumentB2Client(
    newS3Client({
      credentials: {
        accessKeyId: env.S3_UPLOAD_B2_QUARANTINE_ACCESS_KEY,
        secretAccessKey: env.S3_UPLOAD_B2_QUARANTINE_SECRET_KEY,
      },
      region: env.S3_UPLOAD_B2_REGION ?? 'us-west-004',
      endpoint: env.S3_UPLOAD_B2_ENDPOINT,
      forcePathStyle: true,
    })
  );
}

/**
 * The training-data purge's quarantine: its own bucket, copied into with the quarantine client.
 * `undefined` when either is not configured, and then the purge must not delete.
 */
export function getTrainingQuarantine(): { client: S3Client; bucket: string } | undefined {
  const bucket = env.S3_UPLOAD_B2_TRAINING_QUARANTINE_BUCKET;
  const client = getQuarantineS3Client();
  if (bucket && isAllowedModelFileBucket(bucket)) {
    // A quarantine the purge may delete from is no quarantine.
    logToAxiom({
      type: 'error',
      name: 'training-quarantine',
      message: 'training quarantine bucket is a model-file bucket; refusing it',
    }).catch(() => undefined);
    return undefined;
  }
  return bucket && client ? { client, bucket } : undefined;
}

/**
 * Where an object lands in quarantine: its source bucket, then its original key.
 *
 * 🔴 THE SOURCE BUCKET PREFIX IS LOAD-BEARING, NOT DECORATION. Keys are only unique WITHIN a
 * bucket, and this codebase deletes from several (the allowlist names six). Quarantining on the
 * bare key would let an object from one bucket silently overwrite a same-keyed object from
 * another — turning a safety net into a second way to lose data. It also makes a restore
 * unambiguous: the prefix names the bucket to put it back into.
 */
export function quarantineKeyFor(sourceBucket: string, key: string): string {
  return `${sourceBucket}/${key}`;
}

/**
 * Copy an object into quarantine and prove the copy arrived intact.
 *
 * Returns the SOURCE version that was copied, when the backend reports one. That value is what
 * makes the subsequent delete precise: see the call in {@link deleteModelFileObject}.
 *
 * 🔴 IT VERIFIES BY SIZE AND FAILS CLOSED ON "UNKNOWN". `headObject` reports `size: null` when
 * the backend did not give one, and its own docs say a size check must not FIRE on that — which
 * is correct for a check guarding a read path and exactly wrong here. This one guards a DELETE:
 * an unverifiable copy must block it, so `null` on either side is a refusal, not a pass. The two
 * rules are not in conflict; they are different questions about the same `null`.
 *
 * ⚠ A single `CopyObject` is capped by the backend (5 GiB on B2/S3-compatible). Above that this
 * throws, which lands on `copy-failed`, which refuses the delete — so an oversized object is
 * skipped and reported rather than deleted without a copy. (The training purge checks size first
 * and deletes an object over COPY_OBJECT_MAX_BYTES without a copy.) That is the correct failure, but it
 * is a SKIP that recurs every pass, so a persistent `copy-failed` on the same id means the
 * object needs a multipart copy this function does not implement.
 */
export async function copyToQuarantine(args: {
  s3: S3Client;
  sourceBucket: string;
  key: string;
  quarantineBucket: string;
}): Promise<
  { ok: true; sourceVersionId?: string } | { ok: false; reason: 'copy-failed' | 'verify-failed' }
> {
  const { s3, sourceBucket, key, quarantineBucket } = args;
  const destKey = quarantineKeyFor(sourceBucket, key);

  // Read the source size BEFORE the copy. Doing it after would race a concurrent overwrite and
  // compare the new object against the copy of the old one.
  const source = await headObject(sourceBucket, key, s3);
  if (source.status !== 'present' || typeof source.size !== 'number')
    return { ok: false, reason: 'copy-failed' };

  let sourceVersionId: string | undefined;
  try {
    const res = await s3.send(
      new CopyObjectCommand({
        Bucket: quarantineBucket,
        Key: destKey,
        // `CopySource` is a single bucket/key string and must be URL-encoded: model file keys
        // contain characters that otherwise truncate or re-point the source.
        CopySource: `${sourceBucket}/${key}`.split('/').map(encodeURIComponent).join('/'),
      })
    );
    sourceVersionId = res?.CopySourceVersionId ?? undefined;
  } catch {
    return { ok: false, reason: 'copy-failed' };
  }

  const dest = await headObject(quarantineBucket, destKey, s3);
  if (dest.status !== 'present' || typeof dest.size !== 'number' || dest.size !== source.size)
    return { ok: false, reason: 'verify-failed' };

  return { ok: true, sourceVersionId };
}

/**
 * Delete the S3 object referenced by a ModelFile URL.
 * Resolves the correct backend (R2 vs B2) and bucket from the URL itself —
 * never assumes a single bucket env var, since ModelFile URLs span historical
 * R2 buckets (civitai-delivery-worker-prod, civitai-prod-settled, ...).
 * Best-effort: callers should catch errors and log rather than blocking.
 *
 * Gated by MODEL_FILE_BUCKET_ALLOWLIST to prevent a user-supplied url from
 * pointing the delete at an arbitrary bucket (defense in depth — schema
 * validation is z.url() only).
 *
 * `excludeId` is for callers that keep their own row (e.g. `purge-replaced-files`,
 * `delete-old-training-data`) — see `urlsSafeToDelete`.
 *
 * 🔴 Returns a `DeleteModelFileObjectOutcome`; see the type above for why. A caller that only
 * cares about "best effort, don't block" may ignore it, and several do.
 */
/**
 * Where a ModelFile url would be deleted from, or why it would not be — the LOCAL half of the
 * decision, with no database access and no network.
 *
 * 🔴 IT EXISTS SO THERE IS ONE AUTHORITY, NOT TWO. A caller that wants to preview a delete
 * without performing one (a dry run) otherwise has to re-implement backend selection and the
 * allowlist, and the copy drifts from the original the first time either changes — which is
 * exactly the defect class this whole change came out of. `deleteModelFileObject` below is a
 * consumer of this function, not a parallel implementation of it.
 *
 * What it deliberately CANNOT tell you: whether the object is still referenced. That answer needs
 * a query, so a preview built on this function must say it has not checked rather than imply the
 * delete would succeed.
 */
/**
 * Only a plain object url is deleted. A url carrying a query string or fragment is left in place
 * rather than removed; a later by-key sweep can reclaim an object that nothing references.
 */
function urlHasExtraComponents(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.search !== '' || parsed.hash !== '';
  } catch {
    return false;
  }
}

export type ModelFileDeleteTarget =
  | { ok: true; backend: 'b2' | 'default'; bucket: string; key: string }
  | { ok: false; reason: 'empty-url' | 'unparseable' | 'non-canonical-url' }
  // 🔴 `bucket-not-allowed` CARRIES THE BUCKET, and the other two refusals cannot. A refusal that
  // only says "not allowed" is unqueryable: the field that names WHICH foreign bucket was
  // targeted is the whole value of this event to anyone investigating. An earlier version of this
  // type collapsed all three refusals into a bare `reason`, which silently dropped that field
  // from the warn below — the plural helper still logs it, so one event name had two payload
  // shapes and nothing said so.
  | { ok: false; reason: 'bucket-not-allowed'; backend: 'b2' | 'default'; bucket: string };

/** The allowlist half of `resolveModelFileDeleteTarget`, for a place known by bucket and key. */
export function checkModelFileDeleteTarget({
  backend,
  bucket,
  key,
}: {
  backend: 'b2' | 'default';
  bucket: string;
  key: string;
}): ModelFileDeleteTarget {
  if (!key) return { ok: false, reason: 'unparseable' };
  if (!isAllowedModelFileBucket(bucket))
    return { ok: false, reason: 'bucket-not-allowed', backend, bucket };
  return { ok: true, backend, bucket, key };
}

export function resolveModelFileDeleteTarget(url: string): ModelFileDeleteTarget {
  if (!url) return { ok: false, reason: 'empty-url' };
  if (urlHasExtraComponents(url)) return { ok: false, reason: 'non-canonical-url' };
  const b2 = parseB2Url(url);
  if (b2) {
    if (!isAllowedModelFileBucket(b2.bucket))
      return { ok: false, reason: 'bucket-not-allowed', backend: 'b2', bucket: b2.bucket };
    return { ok: true, backend: 'b2', bucket: b2.bucket, key: b2.key };
  }
  const { key, bucket } = parseKey(url);
  if (!key || !bucket) return { ok: false, reason: 'unparseable' };
  if (!isAllowedModelFileBucket(bucket))
    return { ok: false, reason: 'bucket-not-allowed', backend: 'default', bucket };
  return { ok: true, backend: 'default', bucket, key };
}

export async function deleteModelFileObject(
  url: string,
  excludeId?: number,
  // 🔴 QUARANTINE IS OPT-IN PER CALL SITE, AND THAT IS A POLICY DECISION, NOT AN OVERSIGHT.
  // The mechanics live here so there is one authority — the same argument this file already
  // makes for `resolveModelFileDeleteTarget`. What is NOT shared is the choice: turning it on
  // globally would change the behaviour of every existing caller in the same commit that
  // introduced it, including ones whose deletes nobody has re-examined. A caller adopts it
  // deliberately, and its absence leaves that caller byte-for-byte as it was.
  { quarantine = false }: { quarantine?: boolean } = {}
): Promise<DeleteModelFileObjectOutcome> {
  // ⚠ THE LOCAL CHECKS NOW RUN BEFORE THE REFCOUNT QUERY, WHERE THEY USED TO RUN AFTER. Both are
  // still required before anything is deleted, so the guarantee is unchanged; what changes is
  // that a url which can never be deleted no longer costs a database round-trip, and a url that
  // is both still-referenced and non-allowlisted now reports the latter. Ordering the free checks
  // first is also what lets a dry run reuse this decision without touching the database.
  const target = resolveModelFileDeleteTarget(url);
  if (!target.ok) {
    if (target.reason === 'bucket-not-allowed') {
      logToAxiom({
        type: 'warn',
        name: 'model-file-delete-s3-object-blocked',
        // 'r2' rather than 'default' so this payload stays identical to the plural helper's,
        // which is the other producer of this event name. Two shapes under one name is how a
        // group-by silently returns half the truth.
        backend: target.backend === 'b2' ? 'b2' : 'r2',
        bucket: target.bucket,
        url,
      });
    }
    return { deleted: false, reason: target.reason };
  }
  // Refcount check: skip if any live ModelFile row still references this URL.
  // Closes the user-supplied-url hijack: an attacker plants a row with
  // url=victim's url, then deletes their own row. Without this check, the
  // S3 cleanup would delete the victim's bytes.
  const { safe } = await urlsSafeToDelete([url], excludeId);
  if (safe.length === 0) return { deleted: false, reason: 'still-referenced' };

  if (!quarantine) {
    // Constructed inside the branch: both client factories THROW on unconfigured credentials, and
    // the quarantine path below does not use this client at all. Building it up-front would let a
    // missing UPLOAD credential fail a quarantine delete that never needed it.
    await deleteObject(
      target.bucket,
      target.key,
      target.backend === 'b2' ? getB2S3Client() : getS3Client()
    );
    return { deleted: true };
  }

  const quarantineBucket = getQuarantineBucket(target.backend);
  // 🔴 A QUARANTINE BUCKET EQUAL TO THE SOURCE IS NOT A CONFIGURATION, IT IS A TYPO, AND IT IS
  // THE ONE MISCONFIGURATION THAT CAUSES REAL HARM RATHER THAN A REFUSAL. The copy would land in
  // the LIVE bucket under a doubled key, the original would then be deleted for real, and the
  // retention rule this design depends on — written for a bucket that holds only condemned
  // objects — would be expiring live ones. Refused for the same reason and with the same remedy
  // as an unset value: there is no usable quarantine destination, so fix the configuration.
  if (!quarantineBucket || quarantineBucket === target.bucket)
    return { deleted: false, reason: 'quarantine-not-configured' };

  // 🔴 A DIFFERENT CLIENT FROM `s3` ABOVE, AND NOT AN OPTIMISATION — THE COPY IS IMPOSSIBLE
  // WITHOUT IT. `s3` is the upload client, which B2 pins to a single bucket; a server-side copy
  // needs one credential authorised for both source and destination. Measured against the live
  // account: the upload key HEADs its own bucket fine and its CopyObject to another bucket is
  // refused `not entitled`.
  //
  // Absent config lands on the same refusal as an absent bucket, for the same reason: there is no
  // usable quarantine path, and guessing by falling back to the upload client would produce a
  // delete with no copy behind it.
  const quarantineS3 = getQuarantineS3Client();
  if (!quarantineS3) return { deleted: false, reason: 'quarantine-not-configured' };

  const copied = await copyToQuarantine({
    s3: quarantineS3,
    sourceBucket: target.bucket,
    key: target.key,
    quarantineBucket,
  });
  if (!copied.ok)
    return {
      deleted: false,
      reason:
        copied.reason === 'copy-failed' ? 'quarantine-copy-failed' : 'quarantine-verify-failed',
    };

  // 🔴 DELETE THE VERSION WE COPIED, NOT "THE OBJECT" — and the difference decides whether this
  // frees anything at all.
  //
  // On a VERSIONED bucket a delete with no `VersionId` writes a delete marker: the object stops
  // resolving, every byte stays, and nothing ever reclaims it unless a lifecycle rule does. A
  // quarantine built on that would hold the data in TWO places and release it from NEITHER —
  // strictly worse than the plain delete it replaced, while reading in the log as a success.
  // Naming the version makes the removal real, which is only safe because the verified copy
  // above is now the recovery path.
  //
  // 🔴 It also closes a race no wall-clock check could: `CopySourceVersionId` is the version
  // this call actually copied, so an overwrite landing between the copy and the delete is left
  // alone rather than destroyed. Deleting "the current version" instead would destroy the newer
  // bytes and quarantine the older ones.
  //
  // `undefined` is the correct value for an UNVERSIONED backend — there the plain delete already
  // removes the bytes — so this one call is right for both without branching on the backend.
  //
  // 🔴 `quarantineS3`, the SAME client that made the copy — not `s3`. The delete is predicated on
  // that copy, so running it under a different authorisation splits one conditional action across
  // two credentials: the copy could be permitted and the delete refused, or vice versa, and which
  // half survives would depend on config nobody was looking at. One client for the whole
  // sequence keeps "verified copy, then remove the source" a single decision.
  await quarantineS3.send(
    new DeleteObjectCommand({
      Bucket: target.bucket,
      Key: target.key,
      VersionId: copied.sourceVersionId,
    })
  );
  return { deleted: true };
}

/**
 * Batch-delete S3 objects for multiple ModelFile URLs.
 * Groups by `(backend, bucket)` and issues one DeleteObjects call per group —
 * S3 DeleteObjects is per-bucket, so different R2 buckets need separate calls.
 */
export async function deleteModelFileObjects(urls: string[]) {
  // Refcount filter — drop URLs any live ModelFile row still references before
  // grouping. Same hijack-prevention rationale as deleteModelFileObject.
  // Done up-front so a poisoned URL can't piggyback on a legit DeleteObjects call.
  const { safe } = await urlsSafeToDelete(urls);
  if (safe.length === 0) return;

  const groups = new Map<string, { backend: 'b2' | 'r2'; bucket: string; keys: string[] }>();

  for (const url of safe) {
    // Only a plain object url is deleted here, as in deleteModelFileObject; a url with a query
    // string or fragment is left for a by-key sweep.
    if (urlHasExtraComponents(url)) {
      logToAxiom({
        type: 'warn',
        name: 'model-file-delete-s3-object-blocked',
        reason: 'non-canonical-url',
        url,
      });
      continue;
    }
    const b2 = parseB2Url(url);
    if (b2) {
      // Drop URLs targeting non-civitai buckets before they enter a group, so
      // a poisoned ModelFile.url can't piggyback on a legit DeleteObjects call.
      if (!isAllowedModelFileBucket(b2.bucket)) {
        logToAxiom({
          type: 'warn',
          name: 'model-file-delete-s3-object-blocked',
          backend: 'b2',
          bucket: b2.bucket,
          url,
        });
        continue;
      }
      const groupKey = `b2:${b2.bucket}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { backend: 'b2', bucket: b2.bucket, keys: [] };
        groups.set(groupKey, group);
      }
      group.keys.push(b2.key);
      continue;
    }
    const { key, bucket } = parseKey(url);
    if (!key || !bucket) continue;
    if (!isAllowedModelFileBucket(bucket)) {
      logToAxiom({
        type: 'warn',
        name: 'model-file-delete-s3-object-blocked',
        backend: 'r2',
        bucket,
        url,
      });
      continue;
    }
    const groupKey = `r2:${bucket}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { backend: 'r2', bucket, keys: [] };
      groups.set(groupKey, group);
    }
    group.keys.push(key);
  }

  // Resolve clients up-front so a missing-env throw in getB2S3Client doesn't
  // skip the R2 group via a synchronous escape from inside .map().
  // Use allSettled so one group's failure doesn't drop the others.
  // Track bucket per task so partial-failure logs can attribute Errors back to a group.
  const tasks: { bucket: string; promise: ReturnType<typeof deleteManyObjects> }[] = [];
  for (const group of groups.values()) {
    let client;
    if (group.backend === 'b2') {
      try {
        client = getB2S3Client();
      } catch (error) {
        // B2 env not configured in this pod (or partial config / SDK init bug).
        // Skip the B2 group so R2 deletes keep running, but warn-log so we can
        // distinguish "B2 disabled in this pod" (expected) from "B2 broken"
        // (page-worthy) without grepping for silence.
        logToAxiom({
          type: 'warn',
          name: 'model-file-delete-s3-b2-client-unavailable',
          bucket: group.bucket,
          keyCount: group.keys.length,
          error,
        });
        continue;
      }
    } else {
      try {
        client = getS3Client();
      } catch (error) {
        // R2 must be configured in every pod — surface the failure rather than silently skip.
        logToAxiom({
          type: 'error',
          name: 'model-file-delete-s3-objects-client-error',
          bucket: group.bucket,
          error,
        });
        continue;
      }
    }
    // S3/R2 DeleteObjects caps each call at 1000 keys — chunk to stay under the limit.
    for (let i = 0; i < group.keys.length; i += 1000) {
      tasks.push({
        bucket: group.bucket,
        promise: deleteManyObjects(group.bucket, group.keys.slice(i, i + 1000), client),
      });
    }
  }

  // DeleteObjects returns 200 even when individual keys fail — surface those via Errors.
  const results = await Promise.allSettled(tasks.map((t) => t.promise));
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'rejected') {
      logToAxiom({
        type: 'error',
        name: 'model-file-delete-s3-objects-rejected',
        bucket: tasks[i].bucket,
        error: result.reason,
      });
      continue;
    }
    const errors = result.value.Errors;
    if (!errors?.length) continue;
    logToAxiom({
      type: 'error',
      name: 'model-file-delete-s3-objects-partial-failure',
      bucket: tasks[i].bucket,
      errorCount: errors.length,
      sample: errors.slice(0, 10).map((e) => ({ key: e.Key, code: e.Code, message: e.Message })),
    });
  }
}

const DOWNLOAD_EXPIRATION = 60 * 60 * 24; // 24 hours
const UPLOAD_EXPIRATION = 60 * 60 * 12; // 12 hours
const FILE_CHUNK_SIZE = 25 * 1024 * 1024; // 25 MB
const MAX_UPLOAD_PARTS = 1000;

/**
 * Every part URL of a multipart upload is signed up front and expires together, so a
 * slow client on a huge file races one deadline across every part it hasn't reached
 * yet. Growing the chunk keeps the part count — and with it both that race and the
 * odds of hitting at least one transient part failure — bounded regardless of size.
 */
export function getUploadChunkSize(size: number) {
  let chunkSize = FILE_CHUNK_SIZE;
  while (Math.ceil(size / chunkSize) > MAX_UPLOAD_PARTS) chunkSize *= 2;
  return chunkSize;
}

/** Re-sign a single part of an in-flight multipart upload whose original URL expired. */
export async function getUploadPartUrl({
  bucket,
  key,
  uploadId,
  partNumber,
  s3,
}: {
  bucket: string;
  key: string;
  uploadId: string;
  partNumber: number;
  s3?: S3Client | null;
}) {
  if (!s3) s3 = getS3Client();
  const url = await getSignedUrl(
    s3,
    new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
    { expiresIn: UPLOAD_EXPIRATION }
  );
  if (B2_BUCKET_NAMES.has(bucket)) recordB2PresignIssued(bucket);
  return { url };
}

/**
 * Outcome of a single HeadObject probe against an explicit `bucket` + `key`.
 *
 * 🔴 THREE states, not two. `absent` means the bucket ANSWERED that the key is not
 * there (404/NotFound); `unknown` means the bucket could not be consulted at all
 * (missing/rotated credentials, a 403, a network blip, an abort). A caller that
 * rejects on absence MUST treat `unknown` as "don't know" and fail open — collapsing
 * it into `absent` turns an infrastructure hiccup into a user-facing rejection.
 *
 * `size` is the object's `ContentLength`, or `null` when the backend did not report
 * one. `null` is "size unknown", NOT "size zero" — a size check must not fire on it.
 */
export type ObjectHeadResult =
  | { status: 'present'; size: number | null }
  | { status: 'absent' }
  | { status: 'unknown' };

/**
 * HeadObject probe against an explicit bucket + key, returning the object's size as
 * well as its presence.
 *
 * {@link objectExists} is the boolean view of this and delegates to it, so the
 * not-found classification lives in exactly one place. Prefer this one when the
 * caller cares whether the object has any bytes: presence alone cannot tell a
 * finalized object from an empty one.
 *
 * 🔴 Never throws. Resolving the client is inside the try, so an unconfigured
 * environment lands on `unknown` rather than propagating — a probe used to GUARD a
 * working code path must not be able to fail that path by its own absence.
 *
 * 🔴 `abortSignal` is how a caller on a user-facing path bounds this. The client is
 * built with SDK-default retries and no request timeout, so an unbounded probe
 * against a degraded backend turns a guard into a hang. As documented on
 * {@link checkFileExists}, the signal bounds each network attempt but is not a
 * wall-clock cap: the SDK sleeps between retries on a non-abort-aware timer, so
 * worst-case wall time is the budget plus one backoff. An abort surfaces as a plain
 * `AbortError`, which is not a not-found shape, so it lands on `unknown` and the
 * caller fails open like any other "could not consult the bucket" outcome.
 */
export async function headObject(
  bucket: string,
  key: string,
  s3: S3Client | null = null,
  { abortSignal }: { abortSignal?: AbortSignal } = {}
): Promise<ObjectHeadResult> {
  try {
    if (!s3) s3 = getS3Client();
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal,
    });
    return {
      status: 'present',
      size: typeof head?.ContentLength === 'number' ? head.ContentLength : null,
    };
  } catch (e) {
    return isNotFoundError(e) ? { status: 'absent' } : { status: 'unknown' };
  }
}

/** `null` when the bucket couldn't be consulted, so callers can tell that from a real miss. */
export async function objectExists(bucket: string, key: string, s3: S3Client | null = null) {
  const head = await headObject(bucket, key, s3);
  if (head.status === 'present') return true;
  if (head.status === 'absent') return false;
  return null;
}

export async function getMultipartPutUrl(
  key: string,
  size: number,
  s3: S3Client | null = null,
  bucket: string | null = null,
  mimeType?: string,
  chunkSize: number = FILE_CHUNK_SIZE
) {
  if (!s3) s3 = getS3Client();

  if (!bucket) bucket = await getBucket();
  const { UploadId } = await s3.send(
    new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: mimeType })
  );

  const promises = [];
  for (let i = 0; i < Math.ceil(size / chunkSize); i++) {
    promises.push(
      getSignedUrl(
        s3,
        new UploadPartCommand({ Bucket: bucket, Key: key, UploadId, PartNumber: i + 1 }),
        { expiresIn: UPLOAD_EXPIRATION }
      ).then((url) => ({ url, partNumber: i + 1 }))
    );
  }
  const urls = await Promise.all(promises);

  // Browser-direct B2 upload proxy: count ONE issuance per multipart upload (not
  // per part). The CreateMultipartUpload above is a real pod-side send already
  // counted by the client middleware (op=multipart); the UploadPart URLs here are
  // browser-direct and invisible pod-side.
  if (bucket && B2_BUCKET_NAMES.has(bucket)) recordB2PresignIssued(bucket);

  return { urls, bucket, key, uploadId: UploadId, chunkSize };
}

/**
 * Start a multipart upload WITHOUT presigning its parts, for a server-side transfer that uploads
 * parts itself. {@link getMultipartPutUrl} presigns every part up front because the browser has no
 * credentials; a transfer that spans several job runs cannot use those URLs — they expire, and the
 * part count is only known once the source reports its size.
 */
export async function createMultipartUpload({
  bucket,
  key,
  mimeType,
  s3,
}: {
  bucket: string;
  key: string;
  mimeType?: string;
  s3?: S3Client | null;
}) {
  if (!s3) s3 = getS3Client();
  const { UploadId } = await s3.send(
    new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: mimeType })
  );
  if (!UploadId) throw new Error(`S3 returned no UploadId for ${key}`);
  return UploadId;
}

/** Upload one part of an in-flight multipart upload from the pod. Returns the part's ETag. */
export async function uploadPart({
  bucket,
  key,
  uploadId,
  partNumber,
  body,
  s3,
}: {
  bucket: string;
  key: string;
  uploadId: string;
  partNumber: number;
  body: Uint8Array;
  s3?: S3Client | null;
}) {
  if (!s3) s3 = getS3Client();
  const { ETag } = await s3.send(
    new UploadPartCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      Body: body,
    })
  );
  if (!ETag) throw new Error(`S3 returned no ETag for part ${partNumber} of ${key}`);
  return ETag;
}

interface MultipartUploadPart {
  ETag: string;
  PartNumber: number;
}
export function completeMultipartUpload(
  bucket: string,
  key: string,
  uploadId: string,
  parts: MultipartUploadPart[],
  s3: S3Client | null = null
) {
  if (!s3) s3 = getS3Client();
  return s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts },
    })
  );
}

export async function abortMultipartUpload(
  bucket: string,
  key: string,
  uploadId: string,
  s3: S3Client | null = null
) {
  if (!s3) s3 = getS3Client();
  await s3.send(
    new AbortMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
    })
  );
}

/**
 * Classification of an S3/AWS-SDK error thrown while finalizing (complete) or
 * aborting a multipart upload, so the `/api/upload/{complete,abort}` handlers can
 * map it to the RIGHT HTTP status instead of a blind raw 500.
 *
 *  - `not-found`  — the multipart upload no longer exists: it was ALREADY completed
 *    or aborted (a client double-submit / retry-after-success). The AWS-SDK v3
 *    surfaces this as `NoSuchUpload` (HTTP 404). This is a client/STATE fault, not a
 *    server fault: "The specified upload does not exist. The upload ID may be
 *    invalid, or the upload may have been aborted or completed." Retrying it is
 *    futile — the caller should STOP. (This was ~27 raw-500s/12h on dp-prod, the
 *    same `key`+`uploadId` repeating across pods as the client kept retrying.)
 *  - `invalid-parts` — a client/STATE fault in the parts manifest the browser sent
 *    to CompleteMultipartUpload: the ETag+PartNumber array doesn't match what the
 *    backend stored (a part upload silently failed/expired, or a stale ETag), or the
 *    manifest is empty/mis-ordered/malformed. The AWS-SDK v3 surfaces these as
 *    `InvalidPart` ("One or more of the specified parts could not be found. …"),
 *    `InvalidPartOrder`, `EntityTooSmall`, `MalformedXML`, or `InvalidRequest`
 *    ("You must specify at least one part") — ALL HTTP 400. Retrying with the SAME
 *    bad manifest is futile → the caller must STOP and re-upload. Mapped to a
 *    terminal 422 (not a raw 500 that invites SDK retry amplification + pollutes the
 *    500 alert). This was ~25 raw-500s/24h on dp-prod, the dominant residual after
 *    #3065's not-found/transient split.
 *  - `transient` — a retry-able storage-backend blip: an S3/B2 HTTP 5xx, a throttle
 *    / timing signal (`SlowDown` / `RequestTimeout` / `RequestTimeTooSkewed` /
 *    `ServiceUnavailable` / `InternalError`), or a status-less network failure
 *    (`ECONNRESET` / `ETIMEDOUT` / …). Mirror #2972/#3049 → 503 + Retry-After.
 *  - `other`     — anything unrecognized, INCLUDING a genuine server-side bug. Left
 *    to surface as a hard 500 so a real failed upload fails LOUD (never masked as a
 *    silent 409/422/503).
 *
 * AWS-SDK v3 errors carry `error.name` (e.g. `'NoSuchUpload'`, `'SlowDown'`) and
 * `error.$metadata.httpStatusCode`; a pre-response network failure has neither, so
 * it is matched by {@link isUpstreamNetworkError}.
 */
export type S3MultipartErrorClass = 'not-found' | 'invalid-parts' | 'transient' | 'other';

const S3_TRANSIENT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'SlowDown',
  'RequestTimeout',
  'RequestTimeTooSkewed',
  'ServiceUnavailable',
  'InternalError',
]);

// Client/STATE faults in the parts manifest sent to CompleteMultipartUpload — all
// HTTP 400. Terminal: retrying the same bad manifest is futile, the client must
// re-upload. (`InvalidRequest`/"you must specify at least one part" is matched
// separately below since that name is generic and only 400-on-this-path is a
// parts fault.)
const S3_INVALID_PARTS_ERROR_NAMES: ReadonlySet<string> = new Set([
  'InvalidPart',
  'InvalidPartOrder',
  'EntityTooSmall',
  'MalformedXML',
]);

export function classifyS3MultipartError(error: unknown): S3MultipartErrorClass {
  const err = error as
    | { name?: unknown; $metadata?: { httpStatusCode?: unknown } | null }
    | null
    | undefined;
  const name = typeof err?.name === 'string' ? err.name : undefined;
  const httpStatusCode =
    typeof err?.$metadata?.httpStatusCode === 'number' ? err.$metadata.httpStatusCode : undefined;

  // Terminal state fault: the upload is already finalized/aborted → stop retrying.
  if (name === 'NoSuchUpload' || httpStatusCode === 404) return 'not-found';

  // Terminal client/STATE fault: the parts manifest doesn't match what the backend
  // stored (or is empty/mis-ordered/malformed) → re-upload, don't retry as-is.
  if (name && S3_INVALID_PARTS_ERROR_NAMES.has(name)) return 'invalid-parts';
  if (name === 'InvalidRequest' && httpStatusCode === 400) return 'invalid-parts';

  // Retry-able storage-backend failure.
  if (typeof httpStatusCode === 'number' && httpStatusCode >= 500) return 'transient';
  if (name && S3_TRANSIENT_ERROR_NAMES.has(name)) return 'transient';
  if (isUpstreamNetworkError(error)) return 'transient';

  // Unrecognized — keep surfacing as a hard 500 (do NOT mask a real server fault).
  return 'other';
}

type GetObjectOptions = {
  s3?: S3Client | null;
  expiresIn?: number;
  fileName?: string;
  bucket?: string;
  /** Sign a specific object version (getGetUrlByKey only). */
  versionId?: string;
};

const s3Host = new URL(env.S3_UPLOAD_ENDPOINT).host;
const b2Host = env.S3_UPLOAD_B2_ENDPOINT ? new URL(env.S3_UPLOAD_B2_ENDPOINT).host : null;

export function parseKey(fileUrl: string) {
  let url: URL;
  try {
    url = new URL(fileUrl);
  } catch {
    return { key: fileUrl };
  }

  const bucketInPath = url.hostname === s3Host || (b2Host !== null && url.hostname === b2Host);
  if (bucketInPath) {
    const pathParts = url.pathname.split('/');
    return {
      key: pathParts.slice(2).join('/'),
      bucket: pathParts[1],
    };
  }

  return {
    key: url.pathname.split('/').slice(1).join('/'),
    bucket: url.hostname.replace('.' + s3Host, ''),
  };
}

export function isB2Url(url: string): boolean {
  if (!b2Host) return false;
  try {
    return new URL(url).hostname === b2Host;
  } catch {
    return false;
  }
}

/**
 * Extract `{ bucket, key }` from a Backblaze B2 URL. Primary check is the
 * `*.backblazeb2.com` hostname pattern, which works without any env config
 * (important for admin scripts running in pods that don't set
 * `S3_UPLOAD_B2_ENDPOINT`). If the primary check fails, we fall back to
 * matching against the configured endpoint so custom proxies / non-public
 * endpoints still parse correctly when the env IS set.
 *
 * Accepts path-style (`https://s3.<region>.backblazeb2.com/<bucket>/<key>`)
 * and virtual-host style (`https://<bucket>.s3.<region>.backblazeb2.com/<key>`).
 * Returns `null` if neither check recognizes the URL.
 */
export function parseB2Url(rawUrl: string): { bucket: string; key: string } | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  const matchesPublicPattern = url.hostname.endsWith('.backblazeb2.com');
  const matchesConfiguredHost = b2Host !== null && url.hostname === b2Host;
  if (!matchesPublicPattern && !matchesConfiguredHost) return null;

  // Path-style endpoint → bucket is the first path segment.
  // We treat any `s3.*` hostname as path-style, and also whatever shape the
  // configured endpoint advertises (exact hostname match).
  const isPathStyle = url.hostname.startsWith('s3.') || matchesConfiguredHost;
  if (isPathStyle) {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    return { bucket: parts[0], key: parts.slice(1).join('/') };
  }

  // Virtual-host style → first hostname label is the bucket.
  const dotIdx = url.hostname.indexOf('.');
  if (dotIdx <= 0) return null;
  const bucket = url.hostname.slice(0, dotIdx);
  const key = url.pathname.replace(/^\/+/, '');
  if (!key) return null;
  return { bucket, key };
}

/**
 * The urls a ModelFile row may record for an object: the virtual-host and path forms on its store's
 * endpoint, each of which `resolveModelFileDeleteTarget` parses back to the same place. Exact strings,
 * so a lookup matches url by equality.
 */
export function modelFileUrlsFor({
  backend,
  bucket,
  key,
}: {
  backend: 'b2' | 'default';
  bucket: string;
  key: string;
}): string[] {
  const endpoint = backend === 'b2' ? env.S3_UPLOAD_B2_ENDPOINT : env.S3_UPLOAD_ENDPOINT;
  if (!endpoint) return [];
  const { protocol, host } = new URL(endpoint);
  return [`${protocol}//${bucket}.${host}/${key}`, `${protocol}//${host}/${bucket}/${key}`];
}

export async function getGetUrl(
  s3Url: string,
  { s3, expiresIn = DOWNLOAD_EXPIRATION, fileName, bucket }: GetObjectOptions = {}
) {
  if (!s3) s3 = getS3Client();

  const { key: parsedKey, bucket: parsedBucket } = parseKey(s3Url);
  if (!bucket) bucket = parsedBucket ?? env.S3_UPLOAD_BUCKET;
  const command: GetObjectCommandInput = {
    Bucket: bucket,
    Key: parsedKey,
  };
  if (fileName) command.ResponseContentDisposition = attachmentContentDisposition(fileName);

  const url = await getSignedUrl(s3, new GetObjectCommand(command), { expiresIn });
  return { url, bucket, key: parsedKey };
}

export async function getGetUrlByKey(
  key: string,
  { s3, expiresIn = DOWNLOAD_EXPIRATION, fileName, bucket, versionId }: GetObjectOptions = {}
) {
  if (!s3) s3 = getS3Client();

  if (!bucket) bucket = env.S3_UPLOAD_BUCKET;
  const command: GetObjectCommandInput = {
    Bucket: bucket,
    Key: key,
    ...(versionId ? { VersionId: versionId } : {}),
  };
  if (fileName) command.ResponseContentDisposition = attachmentContentDisposition(fileName);

  const url = await getSignedUrl(s3, new GetObjectCommand(command), { expiresIn });
  return { url, bucket, key };
}

/** A HeadObject rejection that definitively means "this key is not in the bucket". */
function isNotFoundError(e: unknown) {
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    err?.name === 'NotFound' || err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404
  );
}

/**
 * HeadObject existence probe.
 *
 * 🔴 TRI-STATE on purpose:
 *  - `true`  — the object is present.
 *  - `false` — the bucket answered, definitively, that the key is absent (404/NotFound).
 *  - `null`  — the bucket could not be consulted at all: missing credentials, a 403 from a
 *              rotated key, a network blip.
 *
 * A caller that REJECTS on absence must treat `null` as "don't know" and fail open.
 * Collapsing `null` into `false` (as this helper used to) turns an infrastructure hiccup
 * into a user-facing rejection — the same fail-open discipline the announcement media
 * check applies for the same reason.
 *
 * 🔴 `abortSignal` is how a caller on a USER-FACING path bounds this. The client is built with
 * SDK-default retries and no request timeout, so an unbounded probe against a degraded backend
 * turns a guard into a hang. The signal is passed once and shared by every retry attempt, so it
 * bounds every network attempt — but it is NOT a wall-clock cap on the call: the SDK's retry
 * middleware sleeps between attempts with a plain, non-abort-aware timer, so a deadline landing
 * mid-backoff lets that sleep run to completion and only the NEXT attempt short-circuits.
 * Worst-case wall time is therefore the budget plus one backoff. (Measured against the installed
 * SDK: a 300 ms budget with a ~5 s backoff in flight returned in ~4.7 s.) An abort surfaces as a
 * plain `AbortError` (no `$metadata`), which is not a not-found shape and is not classified
 * retryable — so the call ends there, lands on `null`, and the caller fails open exactly like any
 * other "could not consult the bucket" outcome.
 */
export async function checkFileExists(
  key: string,
  {
    s3,
    bucket,
    abortSignal,
  }: { s3?: S3Client | null; bucket?: string; abortSignal?: AbortSignal } = {}
): Promise<boolean | null> {
  if (!s3) s3 = getS3Client();

  try {
    const { key: parsedKey, bucket: parsedBucket } = parseKey(key);
    await s3.send(
      new HeadObjectCommand({
        Key: parsedKey,
        Bucket: parsedBucket ?? bucket ?? env.S3_UPLOAD_BUCKET,
      }),
      { abortSignal }
    );
  } catch (e) {
    return isNotFoundError(e) ? false : null;
  }

  return true;
}

export async function getFileMetadata(
  key: string,
  { bucket, s3 }: { bucket?: string; s3?: S3Client } = {}
) {
  s3 ??= getS3Client();
  bucket ??= env.S3_UPLOAD_BUCKET;

  const { key: parsedKey, bucket: parsedBucket } = parseKey(key);
  const data = await s3.send(
    new HeadObjectCommand({
      Key: parsedKey,
      Bucket: parsedBucket ?? bucket,
    })
  );

  return {
    metadata: data.Metadata,
    size: data.ContentLength,
    mimeType: data.ContentType,
    lastModified: data.LastModified,
  };
}

export const serverUploadImage = async ({
  file,
  bucket,
  key,
}: {
  file: File | Blob;
  bucket: string;
  key: string;
}) => {
  const s3Client = getB2ImageS3Client();
  return new Upload({
    client: s3Client,
    params: {
      Bucket: bucket,
      Key: key,
      Body: file,
    },
    queueSize: 4,
    partSize: 5 * 1024 * 1024,
    leavePartsOnError: false,
  });
};
