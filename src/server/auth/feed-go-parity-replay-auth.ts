import { createHmac, timingSafeEqual } from 'crypto';
import { loadAuthEnv } from '@civitai/auth';
import { isFeedGoParityReplay } from '~/server/trpc/feed-go-parity-replay';

/**
 * An AUTHENTICATED feed-go serve-side parity replay: the Go feed service re-asks this app for an
 * answer it already served, with the caller's own credential, and compares the two. The Go service
 * has already done that request's per-key bookkeeping itself (the API key's `lastUsedAt`, the
 * failed-key throttle, the API-key client signals: apps/feed-go/internal/auth), so the replay must
 * not do it a second time. The plain marker (`x-feed-go-parity-replay`, feed-go-parity-replay.ts) is
 * NOT enough for that: any client can send it, so it only ever labels a metric.
 *
 * The proof is `x-feed-go-parity-replay-auth: v1.<unix seconds>.<hex>`, the hex being
 * HMAC-SHA256(AUTH_INTERNAL_TOKEN, "feed-go-parity-replay:v1\n<seconds>\n<METHOD>\n<url>") over the
 * request's own method and URL (path and query, as `req.url` holds them). AUTH_INTERNAL_TOKEN is the
 * service credential both services already hold; only the MAC travels, never the token. A signature is
 * good for REPLAY_AUTH_MAX_SKEW_SECONDS either side of now, for that one method and URL. Anything else
 * (no marker, no or a malformed proof, another URL or method, a stale time, an unset token) is an
 * ordinary request, whose bookkeeping runs as before.
 *
 * Read by exactly the suppressions it gates (feed-go-parity-replay-auth.ledger.test.ts pins them):
 *   - api-key-auth-throttle.ts `decide`: no throttle read, count or 429, and so no failure recorded;
 *   - api-key-auth-throttle.ts `authenticateRequestBearer`: the lookup without the `lastUsedAt` claim
 *     and write (bearer-token.ts `skipLastUsedWrite`);
 *   - api-key-client-signals.ts `recordPersonalApiKeyAuthentication`: no client signal or its metrics;
 *   - session-scope.ts `logScopeDecision`: no second `rest-scope-decision` log line for a request the
 *     Go service already logged.
 */
export const FEED_GO_PARITY_REPLAY_AUTH_HEADER = 'x-feed-go-parity-replay-auth';
export const REPLAY_AUTH_MAX_SKEW_SECONDS = 60;
const DOMAIN = 'feed-go-parity-replay:v1';
const PROOF = /^v1\.(\d{1,12})\.([0-9a-f]{64})$/;

type ReplayRequest = {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
};

/** The MAC the proof carries (exported for the tests and the Go side's literal cases). */
export function parityReplayMac(secret: string, seconds: number, method: string, url: string) {
  return createHmac('sha256', secret)
    .update(`${DOMAIN}\n${seconds}\n${method}\n${url}`)
    .digest('hex');
}

/** Whether `req` proves it is a feed-go parity replay, at `nowMs`, under `secret`. */
export function verifyParityReplay(
  req: ReplayRequest,
  secret: string | undefined,
  nowMs: number
): boolean {
  if (!secret || secret.trim() === '') return false;
  const headers = req.headers ?? {};
  if (!isFeedGoParityReplay(headers)) return false;
  const proof = headers[FEED_GO_PARITY_REPLAY_AUTH_HEADER];
  if (typeof proof !== 'string' || typeof req.method !== 'string' || typeof req.url !== 'string')
    return false;
  const m = PROOF.exec(proof);
  if (!m) return false;
  const seconds = Number(m[1]);
  if (Math.abs(nowMs / 1000 - seconds) > REPLAY_AUTH_MAX_SKEW_SECONDS) return false;
  const want = Buffer.from(parityReplayMac(secret, seconds, req.method, req.url), 'hex');
  const got = Buffer.from(m[2], 'hex');
  return want.length === got.length && timingSafeEqual(want, got);
}

const verdicts = new WeakMap<object, boolean>();

/**
 * Whether the request is an authenticated feed-go parity replay (verifyParityReplay under
 * AUTH_INTERNAL_TOKEN), decided once per request. Never throws: a failure reads as an ordinary request.
 */
export function isAuthenticatedParityReplay(req: unknown): boolean {
  if (!req || typeof req !== 'object') return false;
  const known = verdicts.get(req);
  if (known !== undefined) return known;
  let verdict = false;
  try {
    verdict = verifyParityReplay(
      req as ReplayRequest,
      loadAuthEnv().AUTH_INTERNAL_TOKEN,
      Date.now()
    );
  } catch {
    verdict = false;
  }
  verdicts.set(req, verdict);
  return verdict;
}
