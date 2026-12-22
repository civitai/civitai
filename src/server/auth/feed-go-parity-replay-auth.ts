import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { loadAuthEnv } from '@civitai/auth';
import { env } from '~/env/server';
import { feedGoParityReplayVerifyCounter } from '~/server/prom/api-key-client-signals.metrics';
import { isFeedGoParityReplay } from '~/server/trpc/feed-go-parity-replay';

/**
 * An AUTHENTICATED feed-go serve-side parity replay of `GET /api/v1/model-versions/<id>`: the Go feed
 * service re-asks this app for an answer it already served to an API-key caller, with that caller's own
 * credential, and compares the two (FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS). The replay is a copy of a
 * request already answered, so it does not do that request's per-key bookkeeping again (the readers
 * below). The plain marker (`x-feed-go-parity-replay`, feed-go-parity-replay.ts) is NOT enough: any
 * client can send it, so it only ever labels a metric.
 *
 * The proof is `x-feed-go-parity-replay-auth: v2.<unix seconds>.<hex>`, the hex being HMAC-SHA256 of
 * "feed-go-parity-replay:v2\n<seconds>\n<METHOD>\n<Host>\n<url>\n<hex SHA-256 of the Authorization
 * value, "" when absent>" under the replay key: FEED_GO_PARITY_REPLAY_SECRET, else AUTH_INTERNAL_TOKEN
 * (the service credential both services already hold). Only the MAC travels, never the key. It is bound
 * to one request: its method, its Host, its path and query (a `?token=` included) and its Authorization
 * value, so a proof seen once cannot be reused with another key, host, route or query. It is honoured
 * only on `GET /api/v1/model-versions/<digits>` (the one route feed-go replays signed), and only within
 * REPLAY_AUTH_MAX_SKEW_SECONDS of this app's clock, compared in constant time. Anything else (no proof,
 * a malformed one, another route or method, a stale time, a bad MAC, no key configured) is an ordinary
 * request, bookkept as before.
 *
 * Read by exactly the suppressions it gates (feed-go-parity-replay-auth.ledger.test.ts pins them):
 *   - api-key-auth-throttle.ts `decide`: no throttle read, count or 429, and so no failure recorded.
 *     feed-go applies the same failed-key throttle, on the same keys, to the request it served;
 *   - api-key-auth-throttle.ts `authenticateRequestBearer`: the lookup without the `lastUsedAt` claim
 *     and write (bearer-token.ts `skipLastUsedWrite`). The served request either had no write due
 *     (feed-go hands a due one back, `bearer-last-used`) or feed-go wrote it
 *     (FEED_GO_BEARER_LAST_USED_WRITE);
 *   - api-key-client-signals.ts `recordPersonalApiKeyAuthentication`: no client signal or its metrics.
 *     Not because feed-go recorded them (it does so only with FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL), but
 *     because a signal recorded for the sampled replays alone would be a partial, misleading record.
 * The REST scope decision log is NOT skipped: feed-go writes no such line, so the replay's is the
 * sample's only one.
 */
export const FEED_GO_PARITY_REPLAY_AUTH_HEADER = 'x-feed-go-parity-replay-auth';
/**
 * The proof is made immediately before the replay is sent and checked when this app receives it: the
 * window only has to cover the clock difference between two NTP-synchronised pods and one in-cluster
 * hop, both well under a second. feed-go's ReplayProofMaxSkew is the same.
 */
export const REPLAY_AUTH_MAX_SKEW_SECONDS = 5;
const DOMAIN = 'feed-go-parity-replay:v2';
const PROOF = /^v2\.(\d{1,12})\.([0-9a-f]{64})$/;
/** The one route feed-go replays signed: `GET /api/v1/model-versions/<digits>`, any query. */
const SIGNED_ROUTE = /^\/api\/v1\/model-versions\/[0-9]+(?:\?|$)/;

export type ParityReplayVerdict =
  | 'accepted'
  | 'absent'
  | 'malformed'
  | 'wrong_route'
  | 'stale'
  | 'bad_mac'
  | 'no_secret';

type ReplayRequest = {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
};

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The MAC the proof carries (exported for the tests and the Go side's literal cases). */
export function parityReplayMac(
  secret: string,
  seconds: number,
  method: string,
  host: string,
  url: string,
  authorization: string
) {
  const credential = createHash('sha256').update(authorization).digest('hex');
  return createHmac('sha256', secret)
    .update(`${DOMAIN}\n${seconds}\n${method}\n${host}\n${url}\n${credential}`)
    .digest('hex');
}

/**
 * The verdict on a request carrying the replay marker, at `nowMs`, under `secret`; null for a request
 * without the marker (no replay at all: never counted).
 */
export function parityReplayVerdict(
  req: ReplayRequest,
  secret: string | undefined,
  nowMs: number
): ParityReplayVerdict | null {
  const headers = req.headers ?? {};
  if (!isFeedGoParityReplay(headers)) return null;
  const proof = first(headers[FEED_GO_PARITY_REPLAY_AUTH_HEADER]);
  if (proof === undefined) return 'absent';
  const m = typeof proof === 'string' ? PROOF.exec(proof) : null;
  if (!m) return 'malformed';
  if (req.method !== 'GET' || typeof req.url !== 'string' || !SIGNED_ROUTE.test(req.url))
    return 'wrong_route';
  if (!secret || secret.trim() === '') return 'no_secret';
  const seconds = Number(m[1]);
  if (Math.abs(nowMs / 1000 - seconds) > REPLAY_AUTH_MAX_SKEW_SECONDS) return 'stale';
  const want = Buffer.from(
    parityReplayMac(
      secret,
      seconds,
      req.method,
      first(headers.host) ?? '',
      req.url,
      first(headers.authorization) ?? ''
    ),
    'hex'
  );
  const got = Buffer.from(m[2], 'hex');
  return want.length === got.length && timingSafeEqual(want, got) ? 'accepted' : 'bad_mac';
}

/** Whether `req` proves it is a feed-go parity replay, at `nowMs`, under `secret`. */
export function verifyParityReplay(
  req: ReplayRequest,
  secret: string | undefined,
  nowMs: number
): boolean {
  return parityReplayVerdict(req, secret, nowMs) === 'accepted';
}

/** The replay key: FEED_GO_PARITY_REPLAY_SECRET when set (not blank), else AUTH_INTERNAL_TOKEN. */
export function parityReplaySecret(): string | undefined {
  const dedicated = env.FEED_GO_PARITY_REPLAY_SECRET;
  if (dedicated && dedicated.trim() !== '') return dedicated;
  return loadAuthEnv().AUTH_INTERNAL_TOKEN;
}

const verdicts = new WeakMap<object, boolean>();

/**
 * Whether the request is an authenticated feed-go parity replay, decided (and, for a request carrying
 * the marker, counted: civitai_app_feed_go_parity_replay_verify_total) once per request. Never throws:
 * a failure reads as an ordinary request.
 */
export function isAuthenticatedParityReplay(req: unknown): boolean {
  if (!req || typeof req !== 'object') return false;
  const known = verdicts.get(req);
  if (known !== undefined) return known;
  let verdict: ParityReplayVerdict | null = null;
  try {
    verdict = parityReplayVerdict(req as ReplayRequest, parityReplaySecret(), Date.now());
  } catch {
    verdict = null;
  }
  if (verdict !== null) {
    try {
      feedGoParityReplayVerifyCounter.inc({ result: verdict });
    } catch {
      // A metric never decides a request.
    }
  }
  const accepted = verdict === 'accepted';
  verdicts.set(req, accepted);
  return accepted;
}
