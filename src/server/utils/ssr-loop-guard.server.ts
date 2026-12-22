import type { IncomingMessage, ServerResponse } from 'http';
import type { NextApiRequest } from 'next';
import { FLIPT_FEATURE_FLAGS, isFliptSync } from '~/server/flipt/client';
import { ssrSameUrlLoopTripCounter } from '~/server/prom/ssr-loop-guard.metrics';
import { REDIS_KEYS, redis, type RedisKeyTemplateCache } from '~/server/redis/client';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import { createCachedFlagGate } from '~/server/utils/cached-flag-gate';
import { resolveClientIp } from '~/server/utils/client-ip';
import {
  checkSsrLoop,
  isSignedInSsrLoopSubject,
  isSsrLoopCandidate,
  parseSsrLoopReply,
  SSR_LOOP_KEY_TTL_SECONDS,
  SSR_LOOP_RETRY_AFTER_SECONDS,
  ssrLoopSubject,
  type SsrLoopCounter,
} from '~/server/utils/ssr-loop-guard';

/**
 * The same-URL reload-loop guard's wiring: the counter on the cache cluster, the kill switch, the
 * metric and the 429. The counting and the decision are `~/server/utils/ssr-loop-guard`.
 *
 * `_app.getInitialProps` starts the count (`startSsrLoopCount`) as soon as it knows the viewer —
 * before the settings bootstrap for a request with no credentials, after it otherwise — and settles
 * it (`finishSsrLoopGuard`) just before the page-specific seed and the page itself. A tripped
 * request is marked (`SSR_LOOP_REQ_KEY`) so `createServerSideProps` skips the page's data work; Next
 * still calls the page's getServerSideProps, which is why pages that build their own are never
 * counted (`SSR_LOOP_UNSHIELDED_ROUTES`), and renders nothing for a response already sent.
 *
 * NOT `claimRateLimitAttempt` (`~/server/utils/rate-limit-bucket`), the shared limiter outside tRPC,
 * on purpose. Its engine is a sliding window of stored attempt times that refuses once ONE window
 * holds `limit`, and it never records a refused attempt. This guard needs a sustained shape instead:
 * three consecutive fixed windows each over the limit, with a refused render still counted, so a
 * loop that keeps going stays refused rather than readmitted as its oldest attempts age out. The
 * shared engine also throws a tRPC error rather than answering a page, exempts moderators and
 * non-production deployments, has no flag gate, and stores every attempt time per caller, against
 * one counter per window here.
 */

/**
 * How long a render waits on the counter. Past this the render goes ahead uncounted, so a cache
 * hiccup costs a render at most this much.
 */
export const SSR_LOOP_COUNT_DEADLINE_MS = 50;

/**
 * The kill switch, read at most once per 5s per process. An unreadable flag (no client yet, an
 * evaluation error, a missing key) reads as ON: only `false` turns the guard off.
 */
const guardEnabled = createCachedFlagGate(
  () => isFliptSync(FLIPT_FEATURE_FLAGS.SSR_SAME_URL_LOOP_GUARD) !== false,
  undefined,
  () => Date.now()
);

/** One MULTI on one slot (the key's hash tag): count this render, keep the TTL, read the rest. */
const countOnCache: SsrLoopCounter = async (current, previous) => {
  const reply: unknown = await clusterCacheGuard.call(
    'ssrSameUrlLoopGuard',
    () => {
      const multi = redis
        .multi()
        .incr(current as RedisKeyTemplateCache)
        .expire(current as RedisKeyTemplateCache, SSR_LOOP_KEY_TTL_SECONDS);
      for (const key of previous) multi.get(key as RedisKeyTemplateCache);
      return multi.exec();
    },
    { deadlineMs: SSR_LOOP_COUNT_DEADLINE_MS }
  );
  return parseSsrLoopReply(reply);
};

/**
 * A 429 with `Retry-After` and a one-line text body, never stored by a shared cache. Shared with the
 * crawler budget (`~/server/utils/crawler-budget.server`).
 */
export function sendTooManyRequests(
  res: ServerResponse,
  retryAfterSeconds: number,
  message: string
) {
  res.statusCode = 429;
  res.setHeader('Retry-After', String(retryAfterSeconds));
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(message);
}

function sendLoopRefusal(res: ServerResponse) {
  sendTooManyRequests(
    res,
    SSR_LOOP_RETRY_AFTER_SECONDS,
    'Too many requests for this page. Please wait a moment and try again.'
  );
}

/** What a started count settled to: tripped, with the subject's kind for the metric, or not. */
export type SsrLoopCount = { tripped: false } | { tripped: true; signedIn: boolean };

const NOT_TRIPPED: SsrLoopCount = { tripped: false };

/**
 * Counts this full-page render. Call it as soon as the viewer is known and await it only where the
 * render would go on to the page, so the cache round trip overlaps `_app`'s own work. The deadline
 * runs from the call. NEVER REJECTS: any failure settles to not tripped.
 */
export function startSsrLoopCount({
  req,
  pathname,
  userId,
  verifiedBot,
  count = countOnCache,
  now = Date.now,
}: {
  req: IncomingMessage;
  pathname: string;
  userId: number | null | undefined;
  verifiedBot: boolean;
  count?: SsrLoopCounter;
  now?: () => number;
}): Promise<SsrLoopCount> {
  return (async (): Promise<SsrLoopCount> => {
    if (!isSsrLoopCandidate(req, { verifiedBot, pathname })) return NOT_TRIPPED;
    if (!guardEnabled()) return NOT_TRIPPED;
    const subject = ssrLoopSubject({
      userId,
      ip: typeof userId === 'number' ? null : resolveClientIp(req as NextApiRequest),
      userAgent: req.headers['user-agent'],
    });
    if (!subject) return NOT_TRIPPED;
    const verdict = await checkSsrLoop({
      prefix: REDIS_KEYS.SSR.SAME_URL_LOOP,
      subject,
      url: req.url ?? '',
      nowMs: now(),
      count,
    });
    return verdict === 'tripped'
      ? { tripped: true, signedIn: isSignedInSsrLoopSubject(subject) }
      : NOT_TRIPPED;
  })().catch(() => NOT_TRIPPED);
}

/**
 * Answers 429 on `res` for a tripped count. Returns whether it answered: not when the count did not
 * trip, or when something else already answered (an auth redirect). Never throws.
 */
export async function finishSsrLoopGuard(
  res: ServerResponse | undefined,
  pending: Promise<SsrLoopCount>
): Promise<boolean> {
  try {
    const result = await pending;
    if (!result.tripped || !res || res.headersSent) return false;
    sendLoopRefusal(res);
    ssrSameUrlLoopTripCounter.inc({ viewer: result.signedIn ? 'signed_in' : 'anon' });
    return true;
  } catch {
    return false;
  }
}
