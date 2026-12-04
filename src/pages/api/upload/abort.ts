import type { NextApiRequest, NextApiResponse } from 'next';
import { instrumentApiResponse } from '~/server/prom/http-errors';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import {
  abortMultipartUpload,
  classifyS3MultipartError,
  getUploadS3Client,
  getB2ImageS3Client,
} from '~/utils/s3-utils';
import { logToAxiom } from '~/server/logging/client';
import { sanitizeRelayFallbackOutcome } from '~/utils/relay-fallback-outcome';
import { UPLOAD_SCOPE } from '~/server/auth/route-scopes';
import { withPreviewApiGate } from '~/server/auth/preview-api-gate';

/**
 * Sanitize the caller-supplied failure object before it reaches the event stream.
 *
 * The multipart clients send a bounded shape (`PartFailureReason` in
 * `~/utils/upload-retry`), but this is unauthenticated-body input on a POST route, so it
 * is rebuilt from scratch: only the three known keys pass, with bounded values, and
 * everything else — including a JSON body's own `__proto__` key — is dropped rather than
 * spread. An empty or malformed object becomes `undefined`, which the log sites omit.
 */
function sanitizeClientFailure(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const o = input as Record<string, unknown>;
  const failure: Record<string, unknown> = {};
  if (typeof o.kind === 'string' && o.kind.length > 0 && o.kind.length <= 32) failure.kind = o.kind;
  if (
    Number.isInteger(o.partNumber) &&
    (o.partNumber as number) >= 1 &&
    (o.partNumber as number) <= 10_000
  )
    failure.partNumber = o.partNumber;
  if (Number.isInteger(o.status) && (o.status as number) >= 100 && (o.status as number) <= 599)
    failure.status = o.status;
  return Object.keys(failure).length > 0 ? failure : undefined;
}

/**
 * The S3 object-size ceiling (5 TiB). Nothing the multipart clients upload can be larger, so a
 * bigger value is not a file size and is dropped rather than logged.
 */
const MAX_LOGGED_FILE_SIZE = 5 * 1024 ** 4;

/**
 * Sanitize the caller-supplied file size (bytes) before it becomes a log field.
 *
 * Logged so failed uploads can be grouped by size — in particular, how many were over the
 * relay fallback's size cap and so could never have been rescued by it. Caller-supplied, so
 * only a non-negative safe integer up to `MAX_LOGGED_FILE_SIZE` passes; anything else becomes
 * `undefined`, which the log sites omit (as does a bundle predating the field).
 */
function sanitizeClientFileSize(input: unknown): number | undefined {
  if (!Number.isSafeInteger(input)) return undefined;
  const size = input as number;
  return size >= 0 && size <= MAX_LOGGED_FILE_SIZE ? size : undefined;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const upload = async (req: NextApiRequest, res: NextApiResponse) => {
  // 5xx attribution: bypasses the endpoint wrappers, so its 500s were
  // counter-blind. Listener-only (res.once('finish')); no behavior change.
  instrumentApiResponse(req, res);
  const session = await getApiAuthSession(
    { req, res },
    { whenBanned: 'refuse', scope: UPLOAD_SCOPE, insufficient: 'refuse' }
  );
  if (session === false) return;
  const userId = session?.user?.id;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { bucket, key, type, uploadId, backend, failure, relayOutcome, fileSize } = req.body ?? {};
  const clientFailure = sanitizeClientFailure(failure);
  const clientFileSize = sanitizeClientFileSize(fileSize);
  // Logged unconditionally, unlike `failure` above: a conditional spread would drop the
  // `unknown` row the sanitiser exists to mint.
  const clientRelayOutcome = sanitizeRelayFallbackOutcome(relayOutcome);
  // Same guard as ./complete.ts: the SDK rejects a missing bucket/key/uploadId client-side
  // with an error the classifier would answer as a 500. Still logged after responding — an
  // abort is also the failed-upload telemetry event, and a 400 must not erase it.
  if (!isNonEmptyString(bucket) || !isNonEmptyString(key) || !isNonEmptyString(uploadId)) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(400).json({ error: 'Missing or invalid bucket, key or uploadId' });
    try {
      logToAxiom({
        name: 's3-upload-abort-invalid',
        userId,
        type,
        backend,
        invalid: (['bucket', 'key', 'uploadId'] as const).filter(
          (f) => !isNonEmptyString({ bucket, key, uploadId }[f])
        ),
        ...(isNonEmptyString(key) ? { key } : {}),
        ...(clientFailure ? { failure: clientFailure } : {}),
        ...(clientFileSize !== undefined ? { fileSize: clientFileSize } : {}),
        relayOutcome: clientRelayOutcome,
      });
    } catch {
      /* contained — see the success path */
    }
    return;
  }
  try {
    let s3;
    if (backend === 'backblaze') {
      s3 = getB2ImageS3Client();
    } else if (backend === 'b2') {
      s3 = getUploadS3Client('b2');
    }
    const result = await abortMultipartUpload(bucket, key, uploadId, s3);
    // 🔴 RESPOND BEFORE LOGGING — see the note in the catch block below, and the same
    // note in ./complete.ts. Telemetry must not sit between the work and the answer.
    res.status(200).json(result);
    // 🔴 CONTAINED: this now runs after the response but still inside the S3 try, so an
    // uncontained throw would unwind into the catch below and re-answer a request that
    // already succeeded. Not silent — @civitai/axiom reports its own ingest failures.
    try {
      logToAxiom({
        name: 's3-upload-abort',
        userId,
        type,
        key,
        uploadId,
        backend,
        ...(clientFailure ? { failure: clientFailure } : {}),
        ...(clientFileSize !== undefined ? { fileSize: clientFileSize } : {}),
        relayOutcome: clientRelayOutcome,
      });
    } catch {
      /* contained — see above */
    }
  } catch (e) {
    const error = e as Error;
    console.error('Upload abort error:', error.message, error.stack);

    /**
     * 🔴 CLASSIFY AND RESPOND BEFORE LOGGING. The `await logToAxiom` below used to sit
     * here, ahead of the classifier, so when Axiom's ingest host went unreachable on
     * 2026-08-23 this whole 204/422/503 taxonomy was unreachable with it and every abort
     * left as a 500 — 92 sampled failures on a route that normally emits none, on top of
     * the completions that had already failed and caused the aborts. Full mechanism in
     * ./complete.ts's catch block.
     */
    const errorClass = classifyS3MultipartError(e);
    try {
      if (errorClass === 'not-found') {
        // Aborting an upload that is already gone (completed/aborted) is IDEMPOTENT:
        // the desired end-state — the upload no longer exists — already holds, so this
        // is a success, not a conflict. 204 stops the client retry loop cleanly. (Both
        // callers — s3-upload.store.ts and useS3Upload.tsx — ignore the response
        // entirely, so 204 is safe and terminal.)
        res.status(204).end();
      } else if (errorClass === 'invalid-parts') {
        // A parts-manifest fault (400-class) surfaced on the abort path — terminal, the
        // client must stop retrying and re-upload. 422 Unprocessable Entity mirrors the
        // complete handler. no-store so nothing caches the failure. (Neither caller reads
        // the body, so the status alone is safe.)
        res.setHeader('Cache-Control', 'no-store');
        res.status(422).json({ error: 'Upload parts invalid or incomplete — please re-upload' });
      } else if (errorClass === 'transient') {
        // Retry-able storage-backend blip (S3/B2 5xx, throttle/timing, or network).
        res.setHeader('Retry-After', '2');
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).json({ error: 'Storage temporarily unavailable, please retry' });
      } else {
        // Real server fault → surface loud as a 500.
        res.status(500).json({ error });
      }
    } finally {
      try {
        logToAxiom({
          name: 's3-upload-abort-error',
          userId,
          type,
          key,
          uploadId,
          backend,
          ...(clientFailure ? { failure: clientFailure } : {}),
          ...(clientFileSize !== undefined ? { fileSize: clientFileSize } : {}),
          relayOutcome: clientRelayOutcome,
          error: error.message,
          errorClass,
        });
      } catch {
        /* contained — see the success path */
      }
    }
  }
};

export default withPreviewApiGate(upload);
