import type { NextApiRequest, NextApiResponse } from 'next';
import { isProd } from '~/env/other';
import { instrumentApiResponse } from '~/server/prom/http-errors';
import {
  recordImageUploadRelay,
  type ImageUploadRelayOutcome,
} from '~/server/prom/image-upload-relay.metrics';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { handleEndpointError } from '~/server/utils/endpoint-helpers';
import { rateLimitMetaFor } from '~/server/utils/rate-limit-error';
import { isAllowedOriginRequest } from '~/server/utils/origin-helpers';
import { logToAxiom } from '~/server/logging/client';
import { uploadImageBufferToStore } from '~/utils/s3-utils';
import { trackImageUpload } from '~/server/services/image-upload-action.service';
import {
  recordUploadKeyOwner,
  withholdUnrecordedUploadKey,
} from '~/server/services/image-url-ownership';
import {
  IMAGE_UPLOAD_RELAY_PRODUCER_HEADER,
  sanitizeImageUploadRelayProducer,
  type ImageUploadRelayProducer,
} from '~/utils/image-upload-relay-producer';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { sniffUploadMediaMimeType } from '~/shared/utils/image-magic-bytes';
import { logUploadContentType } from '~/server/utils/upload-content-type';
import { withPreviewApiGate } from '~/server/auth/preview-api-gate';

// FALLBACK upload path, for clients that cannot reach the storage host directly.
//
// The normal path is browser-direct: `/api/v1/image-upload` mints a key and returns
// a presigned PUT URL, and the browser PUTs straight at the storage endpoint. That
// endpoint is a raw storage hostname, not a civitai.com one, so a client whose DNS
// cannot resolve it gets `ERR_NAME_NOT_RESOLVED` on the PUT while every other
// request on the page succeeds — it presents as "uploads are broken for me
// specifically" (see the six reported instances behind this change).
//
// This route relays the bytes through an origin the client has demonstrably already
// resolved — it is talking to us — and performs the store write server-side. Same
// bucket, same backend, same storage-resolver registration, so the resulting object
// is servable exactly as a direct upload would be.
//
// 🔴 FALLBACK ONLY. Do NOT wire this in as the default upload path: every relayed
// byte transits the app servers, so making it the default moves the entire image
// upload bandwidth off the browser-to-storage path and onto us. The client only
// reaches for it after a direct PUT has already failed at the network layer.
//
// 🔴 The key is minted SERVER-SIDE (inside `uploadImageBufferToStore`) and this route
// deliberately accepts NO caller-supplied key. An earlier draft reused the id from
// the presign call so the two paths would agree; that lets a caller name any uuid it
// likes and overwrite another user's object, because the id travels through the
// browser. Minting here closes the overwrite entirely.
//
// ⚠ COST, not swept: when the fallback fires, the presign that preceded it has
// already registered its own key with `sizeBytes: 0` and no object was ever written
// to it. That row is NOT reclaimed by the existing orphan reconciliation, which
// lists bucket OBJECTS and diffs them against the registry — a registry row with no
// object is not in its universe. One stranded row per fallback. Left deliberately
// rather than deleted here, because the direct path also registers `sizeBytes: 0`
// for every SUCCESSFUL upload, so nothing may key a sweep on size alone.
//
// POST /api/v1/image-upload/relay   body: raw image bytes
// -> { id: <uuid key> }

export const config = {
  api: {
    // Raw bytes: the body is the file. `bodyParser` would try to parse it.
    bodyParser: false,
  },
};

/**
 * The size at which Next TRUNCATES a request body, silently.
 *
 * 🔴 This is a property of the framework, not a choice of ours, and it is the reason
 * this route cannot simply pick its own limit. Next 16 caps the body it will hand a
 * route and then just ENDS the stream — the route sees a clean end-of-body, not an
 * error.
 *
 * 🔴 IT APPLIES TO THIS ROUTE BECAUSE OF ITS PATH, NOT BECAUSE IT IS A NEXT ROUTE —
 * do not generalise this to `/api/*`. The cap lives inside `cloneBodyStream()`, which
 * runs only when `src/proxy.ts`'s `matcher` covers the request path. `/api/v1/:path*`
 * is matched, so this route is capped; the matcher's catch-all explicitly EXCLUDES
 * `api`, so an unmatched route receives its body whole. Measured on a deployed
 * preview, one 12,000,000-byte POST per path, reading the server's own
 * `Request body exceeded 10MB for <path>` line:
 *
 *     /api/v1/image-upload/relay       matched     -> truncation warning
 *     /api/trpc/audit.probe            matched     -> truncation warning (*)
 *     /api/blocks/submit-version       NOT matched -> none
 *     /api/mod/clavata-image-process   NOT matched -> none   (since deleted)
 *
 * (*) Matched when measured. `/api/trpc` has since left the matcher (#7128), so it is no
 * longer truncated at 10 MiB; its own 17mb `sizeLimit` is its only body limit now.
 *
 * Both matched arms fired in the same run, so the two absences are real, not a probe
 * wired to nothing. ⚠ An earlier version of this comment asserted the cap as a
 * property of "Next", generalised from a single measurement taken on THIS route — a
 * matched path. A CI gate was then built on that reading and had to be closed
 * unmerged (`#4758`): it would have blocked correct code on every unmatched `/api/*`
 * route. The size axis was measured at both sides of the boundary; the PATH axis was
 * never varied at all.
 *
 * The limit itself is `experimental.proxyClientMaxBodySize`, default **10485760**
 * (`next/dist/server/config-shared.js`), read at runtime as
 * `nextConfig.experimental?.proxyClientMaxBodySize` (`next-server.js`).
 * `next.config.mjs` does not set it, so the default applies.
 *
 * ⚠ NOT `middlewareClientMaxBodySize`, which an earlier version of this comment named,
 * and NOT a top-level key. That spelling is deprecated (Next maps it onto the new one
 * and warns), and because the value is read off `experimental`, a key placed at the
 * TOP LEVEL is never read — so raising it there changes nothing and the truncation
 * persists. Both halves of the old sentence would have cost someone an afternoon.
 *
 * Measured on a deployed preview (Next 16.3.1), sent vs what actually reached the
 * store, reproduced BOTH through the ingress and by POSTing from inside the container
 * straight at the app port — so it is the framework, not a proxy in front:
 *
 *     sent 10,485,760 -> stored 10,485,760   intact
 *     sent 12,000,000 -> stored 10,438,916   TRUNCATED
 *     sent 20,000,000 -> stored 10,483,999   TRUNCATED
 *     sent 55,000,000 -> stored 10,479,830   TRUNCATED
 *
 * The cut is ragged, which is the tell that it is a stream ending early rather than a
 * fixed-size cap. Before the guards below, a valid 14,523,378-byte PNG relayed as a
 * 10,485,209-byte object with no `IEND` terminator — `magick` rejects it with
 * `unexpected end-of-file` — while the route returned `200 {"id": …}`. A corrupt image
 * reported to the user as a successful upload.
 */
export const NEXT_BODY_TRUNCATION_BYTES = 1024 * 1024 * 10;

/**
 * Bounds what this route will buffer in memory, and what it will accept at all.
 *
 * 🔴 Pinned to `NEXT_BODY_TRUNCATION_BYTES` deliberately. It used to be 50MB, to match
 * `constants.mediaUpload.maxImageFileSize` (what the DROPZONE callers of
 * `useCFImageUpload` enforce client-side — `ImageUpload.tsx`, `SimpleImageUpload.tsx`).
 * That constant was UNREACHABLE: Next truncated at 10MB first, so the cap never bound
 * and the 413 branch below was dead code.
 *
 * Raising this above the truncation point requires raising
 * `experimental.proxyClientMaxBodySize` in `next.config.mjs` IN THE SAME CHANGE — that
 * is a repo-wide widening of how large a body every proxy-matched route may receive, so
 * it was not done here. ⚠ Nothing enforces that pairing: a gate for it was built and
 * closed unmerged (`#4758`), and it could not have covered this route anyway, because
 * the scan reads declared `bodyParser.sizeLimit` values and this route sets
 * `bodyParser: false` and declares none. If you raise one, raise the other by hand. It buys little: sampled 111,097 rows of `Image.metadata->>'size'`, **0.679%**
 * of images exceed 10MB (p99 = 7.63MB), and this is a fallback that only fires for
 * clients who cannot resolve the storage host at all. Those few now get an honest 413
 * instead of a silently corrupted file.
 *
 * ⚠ Video is a different population — 17.1% of sampled videos exceed 10MB — so if this
 * route is ever put on a video path, revisit this and the config knob together.
 *
 * A file above this cannot use the fallback; the direct path is unaffected.
 */
export const MAX_RELAY_BYTES = NEXT_BODY_TRUNCATION_BYTES;

/**
 * Ceiling on relays held in memory at once, PER POD.
 *
 * 8 x `MAX_RELAY_BYTES` is **80MB** of body, and `Buffer.concat` roughly doubles that
 * at peak (see `readCappedBody`), so the real bound this sets is **~160MB** — survivable
 * beside a steady-state heap under the pod's memory limit, where an unbounded queue
 * is not. Buffers are external, so `--max-old-space-size` does not bound them and
 * this constant is the only thing that does.
 *
 * ⚠ These numbers were 400MB / ~800MB until this correction — 5x too high. They were
 * computed when `MAX_RELAY_BYTES` was 50MB and were not revisited when it was pinned to
 * the 10MB truncation point in the same change that introduced the pin. Derive them from
 * `MAX_RELAY_BYTES` rather than copying them: this is the figure someone would size a pod
 * memory limit against, or cite when arguing this cap could be raised.
 *
 * 🔴 This is a MEMORY bound, not a throughput target. ⚠ An earlier version of this
 * comment claimed a dropzone batch of 10 against a cap of 8 routinely sheds two, and
 * that shedding is therefore EXPECTED. That was wrong, and it inverted the action it
 * prescribed: the cap is PER POD (see below), `/api/v1/*` is served by a pool whose
 * replica floor is in the dozens, and there is no session affinity — so one browser's
 * concurrent POSTs are spread across pods and would all have to land on the SAME pod
 * to collide. A shed means ~8 concurrent relays hit one pod, which — for a fallback
 * that only fires for clients who cannot resolve the storage host — is an ANOMALY
 * worth investigating, not routine backpressure.
 *
 * The client still retries once on a shed, because a retry is cheap and a lost upload
 * is not. But do not read a 429 as normal, and if you raise this constant, raise it
 * for a measured memory reason rather than to make 429s go away.
 *
 * NOT env-configurable, which means it is not a runtime kill switch — changing it
 * needs a deploy. Left that way on purpose rather than adding an env var to the
 * repo-wide schema in this change; noted as a known gap.
 */
export const MAX_CONCURRENT_RELAYS = 8;

/** Seconds advertised in `Retry-After` when shedding, and honoured by the client. */
export const RELAY_RETRY_AFTER_SECONDS = 2;

/** In-flight relay count for this process. Module-scoped: per pod, not per cluster. */
let inFlight = 0;

/** Test seam — asserting the cap requires observing the counter. */
export function __getInFlightForTest() {
  return inFlight;
}

/**
 * Test seam — reset the counter between cases.
 *
 * Without this a case that leaves a slot held (a timeout, a mutant under test) makes
 * the NEXT case fail for a reason that has nothing to do with it. Measured during
 * round-2 mutation: a stuck shed test produced a false cascading failure in an
 * unrelated case two tests later.
 */
export function __resetInFlightForTest() {
  inFlight = 0;
}

/**
 * The route. Thin on purpose: everything that decides the response lives in
 * `runRelay`, and this wrapper's only extra job is to emit the usage counter.
 *
 * 🔴 THE SPLIT IS THE GUARD, not decoration. A successful relay is otherwise
 * INVISIBLE in production — our request-log stream does not retain fast 2xx responses,
 * traces are head-sampled well below this route's event rate, and the media-location
 * registry records the same backend for a relayed and a direct upload. So the counter
 * is the only evidence this fallback ever rescues anyone, and "someone remembers to
 * add a `recordImageUploadRelay(...)` beside each of the ten `res.status(...)` calls"
 * is not a mechanism. Having `runRelay` RETURN its outcome makes the emit happen
 * exactly once per invocation by construction, and makes a newly-added branch that
 * RETURNS without naming an outcome a COMPILE error (the return type is a closed union
 * with no `undefined` in it) rather than a silently uncounted path.
 *
 * ⚠ RETURNING is the whole of what the compiler checks — "settles the response" is not.
 * A branch that writes a response and falls through — `if (bad) { res.status(400).json(…); }`
 * with no `return` — compiles fine, double-writes the response, and gets counted under
 * whatever outcome control eventually reaches. The type closes the uncounted-EXIT hole,
 * not the missing-`return` one; that one is still on review.
 *
 * The `catch` is what extends that guarantee to the unexpected: without it, a throw
 * from `runRelay` would be the one way out of this handler that records nothing. The
 * error is re-thrown unchanged so the framework still handles it exactly as before —
 * this wrapper observes, it does not intervene.
 */
async function imageUploadRelay(req: NextApiRequest, res: NextApiResponse) {
  // 5xx attribution, matching the direct presign route.
  instrumentApiResponse(req, res);

  // 🔴 SANITISED ONCE, HERE, BEFORE ANY BRANCH CAN RUN — three properties, all
  // load-bearing.
  //
  //  * It is caller-supplied input on a route that accepts a raw body, and it becomes a
  //    Prometheus LABEL. Rebuilt from scratch against a closed set (the same shape as
  //    `sanitizeClientFailure` in `src/pages/api/upload/abort.ts`), so nothing a caller
  //    sends can mint a label value; see `~/utils/image-upload-relay-producer`.
  //  * Reading it before `runRelay` is what lets the `catch` below attribute a
  //    `handler_error`. Derived inside `runRelay` it would be unavailable on exactly the
  //    path that throws before naming an outcome — the one invocation class that would
  //    otherwise have no producer at all.
  //  * ONE derivation feeds BOTH signals (the counter and the `image-upload-relayed` log
  //    event), so the two can never disagree about who asked for the relay.
  const producer = sanitizeImageUploadRelayProducer(
    req.headers[IMAGE_UPLOAD_RELAY_PRODUCER_HEADER]
  );

  let outcome: ImageUploadRelayOutcome;
  try {
    outcome = await runRelay(req, res, producer);
  } catch (e) {
    recordImageUploadRelay('handler_error', producer);
    throw e;
  }
  recordImageUploadRelay(outcome, producer);
}

/**
 * The checks every relay request passes before anything else runs: POST only, the production
 * origin guard, and an authenticated, unbanned session. Shared with the chunked relay
 * (`relay-chunked.ts`) so the two routes cannot drift on who may push bytes through us.
 */
export async function authorizeRelayRequest(
  req: NextApiRequest,
  res: NextApiResponse
): Promise<{ userId: number } | { outcome: ImageUploadRelayOutcome }> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method not allowed' });
    return { outcome: 'method_not_allowed' };
  }

  // CSRF guard. This raw route bypasses the tRPC pipeline, so it never gets
  // createContext's same-origin check. It also accepts an arbitrary Content-Type,
  // which makes a cross-site POST a CORS-*simple* request — no preflight — so
  // without this any third-party page could make a logged-in visitor write
  // attacker-chosen bytes into the media bucket. The direct presign route is not
  // exposed this way (its presigned URL is unreadable cross-origin), so this is new
  // surface rather than parity.
  //
  // ⚠ NOT cookie-only, and the distinction matters. `getServerAuthSession` also
  // accepts `Authorization: Bearer <api key>` and `?token=`, and this route lives
  // under the public `/api/v1/` namespace. `blocks/submit-version.ts` uses the same
  // expression and is not cookie-only either (a signed-in session or a full-access
  // personal key, `requireFullScopeSession`); it too 403s a prod bearer client that
  // sends no Origin, rather than exempting it.
  // 🔴 FULL PATH, because there are two: `src/pages/api/blocks/submit-version.ts` is
  // the one meant. Its `/api/v1/` sibling is BEARER-only and deliberately OMITS the
  // origin guard entirely (it would break the headless CLI, which sends no Origin) —
  // i.e. the nearer-looking precedent argues the OPPOSITE of this paragraph.
  // `createContext.ts` does exempt bearer callers, deriving `isBearerAuth` from an
  // apiKeyId that only exists AFTER the session lookup.
  //
  // So this check is deliberately WIDER than either precedent: it 403s an API-key
  // client with no Origin. Chosen on purpose — the relay exists to rescue BROWSERS
  // whose DNS cannot resolve the storage host, and a non-browser client has neither
  // that failure mode nor any reason to push bytes through us instead of straight at
  // the store. It runs BEFORE the session lookup so an unauthenticated cross-origin
  // probe costs nothing. Revisit both the placement and this paragraph together if a
  // bearer client ever needs the fallback.
  if (isProd && !isAllowedOriginRequest(req)) {
    res.status(403).json({ error: 'Cross-origin request blocked' });
    return { outcome: 'forbidden_origin' };
  }

  const session = await getApiAuthSession(
    { req, res },
    { whenBanned: 'refuse', scope: { scope: TokenScope.MediaWrite }, insufficient: 'refuse' }
  );
  if (session === false) return { outcome: 'unauthorized' };
  const userId = session?.user?.id;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return { outcome: 'unauthorized' };
  }
  return { userId };
}

async function runRelay(
  req: NextApiRequest,
  res: NextApiResponse,
  producer: ImageUploadRelayProducer
): Promise<ImageUploadRelayOutcome> {
  const auth = await authorizeRelayRequest(req, res);
  if ('outcome' in auth) return auth.outcome;
  const { userId } = auth;

  // 🔴 Bound the memory this route can hold at once. It buffers whole, and
  // `Buffer.concat` allocates a second copy while the chunk array is still live, so
  // peak is ~2x the body — Buffers are external, so `--max-old-space-size` does not
  // bound them and only the pod's memory limit does. Without a cap, N concurrent
  // max-size relays are an OOMKill of the whole pod, taking every unrelated request
  // on it down too. Shedding here is strictly better: the client keeps its original
  // error and the direct path is untouched.
  if (!tryAcquireRelaySlot(res)) return 'busy';
  try {
    let body: Buffer;
    try {
      body = await readCappedBody(req, res, MAX_RELAY_BYTES);
    } catch (e) {
      if (e instanceof PayloadTooLargeError || e instanceof TruncatedBodyError) {
        // The 413 / 400 was already written by `readCappedBody` — see the notes there.
        // 🔴 Returning here is what skips the store write: neither a refused nor an
        // incomplete body may reach `uploadImageBufferToStore`.
        //
        // The two share a status family but NOT an outcome: `too_large` means we
        // refused the request, `truncated` means we could not trust what arrived. They
        // are separated here for the same reason they are separate error classes —
        // folding them would let a truncation regression hide inside the size-limit
        // count, which is exactly the confusion the 413/400 split exists to prevent.
        return e instanceof PayloadTooLargeError ? 'too_large' : 'truncated';
      }
      res.status(400).json({ error: 'Failed to read upload body' });
      return 'read_error';
    }

    if (body.length === 0) {
      res.status(400).json({ error: 'Empty upload body' });
      return 'empty';
    }

    const contentTypeHeader = req.headers['content-type'];
    const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;

    // The object is stored under what its bytes are, never the declared header.
    const sniffed = sniffUploadMediaMimeType(body);
    const storedType = sniffed ?? 'application/octet-stream';

    try {
      // `uploadImageBufferToStore` returns { key, backend }; the direct presign route
      // calls the same value `id` in its response, so keep the wire shape identical.
      const { key } = await uploadImageBufferToStore(body, { contentType: storedType });
      if (sniffed !== contentType)
        logUploadContentType({
          route: 'relay',
          reason: sniffed ? 'mismatch' : 'unrecognised-bytes',
          userId,
          key,
          declared: contentType,
          derived: sniffed ?? undefined,
          stored: storedType,
        });
      // After the store write: the store mints the key. A refusal (when on) wastes at most one
      // relay body, which is capped small.
      if (withholdUnrecordedUploadKey(res, await recordUploadKeyOwner(key, userId)))
        return 'owner_unrecorded';
      trackImageUpload(req, res, key, userId);
      res.status(200).json({ id: key });
      // One event per relayed upload. The usage counter (below) says THAT relays
      // happen; this says WHO — the only signal that can size the population of
      // clients that cannot reach the storage host directly (the 2026-09
      // image-upload investigation had no per-user source for this). `producer` rides
      // BOTH signals deliberately: the counter can tell you which upload path is being
      // rescued in aggregate, and this event is what lets you go and look at the
      // individual rescues behind a number that moved. Contained: the
      // bytes are already stored, so a telemetry failure must not fail the route.
      try {
        logToAxiom({
          name: 'image-upload-relayed',
          userId,
          bytes: body.length,
          // 🔴 UNCONDITIONAL, unlike `contentType` beside it. The sanitiser is TOTAL —
          // an absent header is already `unknown` here and an unrecognised one `other` —
          // so there is no falsy case to omit, and omitting the field would make "an
          // older bundle rescued this upload" and "the field was never added" the same
          // observation in the event stream, the ambiguity this discriminator exists to
          // remove.
          //
          // ⚠ This said "absent OR UNRECOGNISED … is already `unknown`". It was written
          // when the two shared a bucket and outlived the commit that split them by ten
          // rounds — so the file that PERFORMS the split carried a sentence asserting the
          // fold, on the one field an operator reads to reconcile a moving `other`.
          //
          // 🔴 The VALUE must stay this `producer` binding rather than a second read of
          // the header. Two derivations of one fact are two chances to disagree, and the
          // divergence would be invisible: the counter would stay perfectly bounded while
          // an unsanitised string went into the event. The pairing is asserted in
          // `src/__tests__/pages/api/v1/image-upload/relay.test.ts` on crafted input,
          // which is the only input class on which the two CAN differ.
          //
          // ⚠ Scope: this event fires only on a SUCCESSFUL relay. The counter is the
          // signal that covers refusals; do not read the event stream as the population
          // of relay attempts.
          producer,
          ...(contentType ? { contentType } : {}),
        });
      } catch {
        /* contained — see above */
      }
      // 🔴 The ONLY path that returns `success`, and it is AFTER the store write
      // resolved. A relay that answered 200 without the bytes landing would be the
      // corruption this route's other guards exist to prevent, so the counter must
      // never be able to claim a rescue the store did not perform.
      return 'success';
    } catch (e) {
      // 🔴 NOT `error.message`. This path's errors come from the AWS SDK's
      // PutObjectCommand, whose messages carry bucket names, endpoint hostnames,
      // request ids and signature detail — returning them verbatim discloses
      // infrastructure to any logged-in caller, and puts this route on the
      // rest-error-envelope ledger's offender set. `handleEndpointError` genericises
      // the wire body, logs the real cause, and maps a client disconnect to 499 so it
      // stays out of the 5xx SLO.
      handleEndpointError(res, e);
      return 'store_error';
    }
  } finally {
    // `finally`, not a tail decrement: every early `return` above is inside the try,
    // and a leaked slot is permanent — the route would wedge, shedding every request
    // with 429 until the pod restarts, which is a worse failure than the one the cap
    // prevents.
    releaseRelaySlot();
  }
}

/**
 * Take one of the per-pod buffering slots, or write the 429 and return false.
 *
 * Shared with the chunked relay's piece requests, which buffer a body too: ONE counter for both
 * routes is what keeps `MAX_CONCURRENT_RELAYS` a bound on what this process can hold, rather than
 * one bound per route. The caller must `releaseRelaySlot()` in a `finally`.
 */
export function tryAcquireRelaySlot(res: NextApiResponse): boolean {
  if (inFlight >= MAX_CONCURRENT_RELAYS) {
    // 🔴 429, NOT 503. `instrumentApiResponse` counts every `status >= 500` into
    // `civitai_app_http_errors_total`, so shedding with a 5xx makes deliberate,
    // healthy load-shedding indistinguishable from a server fault in this route's
    // own error attribution — the same reasoning that makes `handleEndpointError`
    // map a client disconnect to 499. 429 is also the honest semantic: the request
    // was fine, there was no capacity for it right now.
    res.setHeader('Retry-After', String(RELAY_RETRY_AFTER_SECONDS));
    res.status(429).json({
      error: 'Upload fallback is busy',
      rateLimit: rateLimitMetaFor(RELAY_RETRY_AFTER_SECONDS),
    });
    return false;
  }
  inFlight += 1;
  return true;
}

export function releaseRelaySlot() {
  inFlight -= 1;
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super('Payload too large');
    this.name = 'PayloadTooLargeError';
  }
}

/**
 * The request body ended before the client's declared `Content-Length`.
 *
 * Distinct from `PayloadTooLargeError` on purpose: that one means we refused the
 * request, this one means we could not trust what we received. Both must skip the
 * store write, and both have already written their own status.
 */
export class TruncatedBodyError extends Error {
  constructor() {
    super('Request body was truncated');
    this.name = 'TruncatedBodyError';
  }
}

/**
 * Buffer the request body, aborting as soon as it exceeds `limit`.
 *
 * The check is on the RUNNING total rather than on the finished buffer: the point is
 * to stop allocating, so a caller cannot spend our memory by streaming an
 * arbitrarily large body that we only measure at the end. `Content-Length` is not
 * trusted for this — it is caller-supplied and may be absent under chunked encoding.
 *
 * 🔴 The 413 is written HERE, and NOTHING is done to the socket afterwards. Both
 * halves matter, and this is the fourth attempt — the first three were each measured
 * wrong, so the arms are recorded rather than the conclusion.
 *
 * Attempt 1 wrote the status then called `req.destroy()`. That tears down the SHARED
 * socket and discards queued writes rather than flushing them: ECONNRESET, no status.
 *
 * Attempt 2 removed the destroy and set `Connection: close`. Also loses it: `res.end()`
 * on a close-delimited response sets `_last`, `resOnFinish` calls `socket.destroySoon()`,
 * and closing a socket with unread inbound data RSTs. EPIPE, no status.
 *
 * Attempt 3 kept `Connection: close` off AND added `req.resume()` to drain, believing
 * the drain was what delivered the status. It is not, and the resume was INERT:
 * `readCappedBody` drives the stream's async iterator, which keeps a `'readable'`
 * listener registered, and `Readable.resume()` is a no-op while `readableListening` is
 * true — it sets `flowing = false` and the stream stays paused.
 *
 * Measured against a real HTTP client, Node 24.19.0, 5 runs per arm, 64MB body / 1MB
 * limit — note the middle two rows are IDENTICAL, which is what settles it:
 *
 *     req.destroy()                      -> ECONNRESET, no 413      5/5
 *     Connection: close                  -> EPIPE,      no 413      5/5
 *     neither (this code)                -> 413 + body              5/5, 3.7MB read
 *     neither + req.resume()             -> 413 + body              5/5, 3.7MB read
 *     neither + a REAL drain             -> 413 + body              5/5, 64MB read
 *
 * So: NOT closing the connection is the entire fix. The drain was removed because it
 * bought nothing — and a real one (clearing the iterator's listener first) would pull
 * the whole rejected body over the wire, which is a cost worth NOT paying for a request
 * we have already refused. The client gets its status either way; the unread remainder
 * simply back-pressures and the socket closes on the keep-alive path a few seconds later.
 *
 * ⚠ The in-flight slot is NOT held for any of this: the throw below returns through the
 * `finally` that releases it, measured at ~2ms. A slow client cannot hold a slot by
 * dribbling a rejected body.
 *
 * ⚠ Measured at the pod hop only. Traefik sits in front in production and `Connection`
 * is hop-by-hop, so what a browser finally sees is NOT established here. The unit test
 * cannot see delivery either — it drives a `Readable.from` and an object literal — so it
 * pins the calls this measurement showed matter, and nothing more.
 */
export async function readCappedBody(
  req: NextApiRequest,
  res: NextApiResponse,
  limit: number
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  // Declared length, when the client sends one. `fetch` with a `File`/`Blob` body
  // always does, which is every real caller of this route; chunked senders will not,
  // hence every use below is conditional.
  const declaredRaw = req.headers['content-length'];
  const declared = Number(Array.isArray(declaredRaw) ? declaredRaw[0] : declaredRaw);
  const hasDeclared = Number.isInteger(declared) && declared >= 0;

  // 🔴 Reject an over-size body BEFORE reading a byte of it.
  //
  // This is what makes the 413 reachable at all. Next truncates at
  // `NEXT_BODY_TRUNCATION_BYTES` (see that constant), so once `limit` is at the
  // truncation point the running-total check below can never trip — the stream ends
  // at the cap instead of exceeding it. Reading the DECLARED length gets us the
  // refusal before the framework silently cuts anything, and costs no buffering.
  //
  // Trusting `Content-Length` to REJECT is safe in a way trusting it to ACCEPT is not:
  // a client that under-declares still gets caught by the running-total check, and a
  // client that over-declares only harms itself. That asymmetry is why this does not
  // contradict the note about not trusting the header for the cap.
  if (hasDeclared && declared > limit) {
    if (!res.headersSent) {
      res.status(413).json({ error: 'File too large for the upload fallback' });
    }
    throw new PayloadTooLargeError();
  }

  // 🔴 Iterated MANUALLY rather than with `for await`. Breaking out of a `for await`
  // invokes the iterator's `return()`, which DESTROYS the underlying stream — the
  // exact socket teardown that loses the status, applied by the language rather than
  // by us. Measured: with `for await`, a destroy lands right after the 413 write.
  // Driving `next()` by hand and never calling `return()` leaves the socket intact so
  // the response can flush and the drain below can run.
  const iterator = req[Symbol.asyncIterator]();
  for (;;) {
    const { value, done } = await iterator.next();
    if (done) break;
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    total += buf.length;
    if (total > limit) {
      if (!res.headersSent) {
        // NO `Connection: close`, and NO drain. Measured: the close is what destroys
        // the socket before the status reaches the client, and the drain is inert here
        // (and pointless if made real). See the note above.
        res.status(413).json({ error: 'File too large for the upload fallback' });
      }
      // Drop what we buffered — we have rejected it and are about to unwind.
      chunks.length = 0;
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  // 🔴 The body ended EARLY — never store a partial object.
  //
  // Next's truncation is indistinguishable from a clean end-of-body at the stream
  // level: no error, no event, the iterator simply reports `done`. Without this check
  // the route buffers the fragment, treats it as the whole file, PUTs it and returns
  // `200 {"id": …}` — the caller is told the upload succeeded and gets a permanently
  // corrupt image. That is strictly worse than the failure this route exists to fix,
  // because a failed direct PUT is at least visible.
  //
  // Comparing against the declared length is the only signal available here. It also
  // catches a client that died mid-upload, which deserves the same treatment: we did
  // not receive the file, so we must not write one.
  //
  // 400 rather than 413 — the request was not too large (that is refused above,
  // before reading), it was incomplete. Distinguishing them keeps a truncation
  // regression from hiding inside the size-limit case.
  if (hasDeclared && total < declared) {
    if (!res.headersSent) {
      res.status(400).json({ error: 'Upload body was incomplete' });
    }
    chunks.length = 0;
    throw new TruncatedBodyError();
  }

  return Buffer.concat(chunks);
}

export default withPreviewApiGate(imageUploadRelay);
