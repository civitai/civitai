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
 * Called from `_app.getInitialProps` once the session is known and before the page's
 * `getServerSideProps`; a tripped request is marked (`SSR_LOOP_TRIPPED_REQ_KEY`) so
 * `createServerSideProps` skips the page's data work, and Next renders nothing for a response that
 * was already sent.
 */

/**
 * How long a render waits on the counter. The cache answers in about a millisecond; past this the
 * render goes ahead uncounted, so a cache hiccup costs a render at most this much.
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

function sendLoopRefusal(res: ServerResponse) {
  res.statusCode = 429;
  res.setHeader('Retry-After', String(SSR_LOOP_RETRY_AFTER_SECONDS));
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end('Too many requests for this page. Please wait a moment and try again.');
}

/**
 * Counts this full-page render and, when the viewer is in a same-URL loop, answers 429 on `res`.
 * Returns whether it answered. Never throws: any failure renders the page as usual.
 */
export async function applySsrLoopGuard({
  req,
  res,
  userId,
  verifiedBot,
  count = countOnCache,
  now = Date.now,
}: {
  req: IncomingMessage;
  res: ServerResponse | undefined;
  userId: number | null | undefined;
  verifiedBot: boolean;
  count?: SsrLoopCounter;
  now?: () => number;
}): Promise<boolean> {
  try {
    if (!res || res.headersSent) return false;
    if (!isSsrLoopCandidate(req, { verifiedBot })) return false;
    if (!guardEnabled()) return false;
    const subject = ssrLoopSubject({
      userId,
      ip: typeof userId === 'number' ? null : resolveClientIp(req as NextApiRequest),
      userAgent: req.headers['user-agent'],
    });
    if (!subject) return false;
    const verdict = await checkSsrLoop({
      prefix: REDIS_KEYS.SSR.SAME_URL_LOOP,
      subject,
      url: req.url ?? '',
      nowMs: now(),
      count,
    });
    if (verdict !== 'tripped' || res.headersSent) return false;
    sendLoopRefusal(res);
    ssrSameUrlLoopTripCounter.inc({ viewer: subject.startsWith('u:') ? 'signed_in' : 'anon' });
    return true;
  } catch {
    return false;
  }
}
