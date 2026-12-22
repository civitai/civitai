import type { NextApiRequest, NextApiResponse } from 'next';
import { getServerAuthSession } from '~/server/auth/get-server-auth-session';
import { Tracker } from './clickhouse/client';
import { resolveClientIpOrNull } from '~/server/utils/client-ip';
import { isProd } from '~/env/other';
import { getFeatureFlagsLazy } from '~/server/services/feature-flags.service';
import { getRequestDomainColor } from '~/server/utils/server-domain';
import { requestVerifiedCrawler } from '~/server/utils/browsing-level';
import { isAllowedOriginRequest } from '~/server/utils/origin-helpers';
import { getRequestCredential } from '~/server/auth/request-credential';
import { withTrpcModeratorView } from '~/server/auth/full-user-credential';
import { trpcViewer } from '~/server/auth/api-auth-session';
import { rethrowSessionUnconfirmed } from '~/server/auth/session-unconfirmed';
import {
  API_KEY_AUTH_THROTTLED_MESSAGE,
  requestApiKeyAuthRefusal,
} from '~/server/auth/api-key-auth-throttle';
import { rateLimitMetaFor, throwRateLimited } from '~/server/utils/rate-limit-error';

type CacheSettings = {
  browserTTL?: number;
  edgeTTL?: number;
  staleWhileRevalidate?: number;
  tags?: string[];
  canCache?: boolean;
  skip: boolean;
};

export const createContext = async ({
  req,
  res,
}: {
  req: NextApiRequest;
  res: NextApiResponse;
}) => {
  // An API key from a source throttled for repeated failed key authentication: every call in the
  // request is refused with TOO_MANY_REQUESTS and its retry time (Retry-After), the key unread
  // (api-key-auth-throttle.ts; enforce mode only).
  const throttled = await requestApiKeyAuthRefusal(req);
  if (throttled)
    throwRateLimited(rateLimitMetaFor(throttled.retryAfterSeconds), API_KEY_AUTH_THROTTLED_MESSAGE);
  const session = await getServerAuthSession({ req, res, scope: 'defer' }).catch(
    rethrowSessionUnconfirmed
  );
  // ATTRIBUTION surface. `ctx.ip` labels a caller for tracking, audit trails and
  // actor hashing; it is not an input to an allow/deny decision, so it takes the
  // derivation that always yields a label rather than the fail-closed one that
  // collapses non-edge callers onto a shared hop. See the "CHOOSING BETWEEN THE
  // TWO PREDICATES" section in `~/server/utils/client-ip`.
  //
  // The `''` sentinel is PRESERVED deliberately. `ctx.ip` is read in 23 places,
  // and two of them treat a falsy address as meaningfully different from a
  // non-address string: `base.reward.ts` folds `''` to `undefined` before it
  // reaches a buzz-transaction idempotency key, and the captcha verifier
  // forwards the value to an external API as a remote address. Only WHICH
  // address is derived changes here — the unresolvable case is byte-identical.
  const ip = resolveClientIpOrNull(req) ?? '';
  // Bearer/API-key auth carries no cookies, so CSRF does not apply.
  const isBearerAuth = (req as any).context?.apiKeyId != null;
  const acceptableOrigin = !isProd || isBearerAuth || isAllowedOriginRequest(req);
  // Pass the already-resolved session so high-volume tracking routes
  // (e.g. track.addView ~100/s on api-primary) skip the Tracker's own
  // getServerAuthSession call. Matters for ANONYMOUS requests: a null session
  // isn't memoized by req.context.session, so the lazy path re-decrypted the
  // JWE on every track() call (authenticated requests already cache-hit).
  // The full session, banned or not: a banned account's activity is still attributed to it.
  const track = new Tracker(req, res, session);
  // Keyed on the full session: a banned session still reaches its own appeal state, which a shared
  // cache must never keep.
  // A streamed batch's headers are written before any procedure runs, so a resolver cannot
  // take its answer back out of the edge cache. Browsers batch only when signed in.
  // A verified crawler's answers can differ from a signed-out visitor's at the same URL, and the
  // edge keys only on the URL.
  const cacheable = !session?.user && !req.query?.batch && requestVerifiedCrawler(req) === null;
  const cache: CacheSettings | null = {
    browserTTL: cacheable ? 60 : 0,
    edgeTTL: cacheable ? 60 : 0,
    staleWhileRevalidate: cacheable ? 30 : 0,
    canCache: true,
    skip: false,
  };
  const domain = getRequestDomainColor(req) ?? 'blue';

  // Abort downstream work (Meili, DB calls that plumb signal) when the client
  // disconnects — e.g. when the image feed's slow-fetch timeout cancels a hung
  // request. Saves pod CPU on requests whose response will never be read.
  //
  // Listen on `res` (per-request) rather than `req.socket` (long-lived,
  // reused across keep-alive requests). `res.close` fires once when the
  // underlying connection terminates OR after `res.end()` completes, covering
  // both abnormal client disconnect and normal completion. Because `res` is
  // per-request and not reused, the listener is reclaimed by GC when `res`
  // becomes unreferenced — no manual detach needed, and no accumulation on
  // the keep-alive socket.
  const abortController = new AbortController();
  const onDisconnect = () => {
    if (!res.writableEnded && !abortController.signal.aborted) abortController.abort();
  };
  res.once('close', onDisconnect);

  // apiKeyId / subject are only present when auth came from a Bearer token.
  // Modeled as optional (undefined when absent) so DeepNonNullable<Context> in
  // controller signatures can collapse them to required fields when the caller
  // already knows the request is token-auth'd.
  const credential = getRequestCredential(req);
  const { tokenScope, apiKeyId, apiKeyType, subject } = credential;
  // A banned viewer stays here (trpcViewer moves it to `bannedUser`), so the appeal flags still reach it.
  const viewer = withTrpcModeratorView(session?.user, credential);
  // The author capability is the account's, not the credential's: read it only via `appBlocksAuthorAccount`.
  const authorSubject: { appBlocksAuthorSubject?: typeof viewer } = {
    appBlocksAuthorSubject: session?.user,
  };

  // Tag content-creation tracking with how the request was authenticated (web vs.
  // personal API key vs. OAuth app) so moderators can trace agent/API activity.
  track.setProvenance({ subject, apiKeyId });

  return {
    ...trpcViewer(viewer),
    ...authorSubject,
    acceptableOrigin,
    // The full session's flags: the site appeal form's procedures are flag-gated, and a banned
    // account must still reach them.
    features: getFeatureFlagsLazy({ user: viewer, req }),
    track,
    ip,
    cache,
    res,
    req,
    domain,
    signal: abortController.signal,
    tokenScope,
    apiKeyId,
    apiKeyType,
    subject,
    // Optional, so the contexts built outside a session (public API, server-side helpers) omit it.
    ...(session?.impersonatedBy != null
      ? {
          impersonatedBy: session.impersonatedBy,
          impExp: session.impExp as number | undefined,
          impId: session.impId as string | undefined,
        }
      : {}),
    // Set only by `getServerProxySSGHelpers` (page renders and the page-data routes), never by input.
    ...({} as { ssr?: true }),
  };
};

export const publicApiContext = async (req: NextApiRequest, res: NextApiResponse) => {
  return {
    user: undefined,
    acceptableOrigin: true,
    features: getFeatureFlagsLazy({ req }),
    track: new Tracker(req, res),
    // ATTRIBUTION surface — see the note on `ip` in `createContext` above.
    ip: resolveClientIpOrNull(req) ?? '',
    cache: {
      browserCacheTTL: 3 * 60,
      edgeCacheTTL: 3 * 60,
      staleWhileRevalidate: 60,
      canCache: true,
      skip: false,
    },
    res,
    req,
  };
};

export type Context = AsyncReturnType<typeof createContext>;

/**
 * Context shape for protected procedures, where `user` (and other base fields)
 * are guaranteed non-null but `apiKeyId`/`apiKeyType`/`subject`/`impersonatedBy` legitimately
 * remain nullable (session auth has no apiKeyId; most sessions are no impersonation), and
 * `appBlocksAuthorSubject` and `ssr` stay optional (most contexts do not set them).
 * Replaces `DeepNonNullable<Context>` for
 * controllers, which would otherwise strip the nullability of these fields.
 */
export type ProtectedContext = Omit<
  DeepNonNullable<Context>,
  | 'apiKeyId'
  | 'apiKeyType'
  | 'subject'
  | 'bannedUser'
  | 'impersonatedBy'
  | 'impExp'
  | 'impId'
  | 'appBlocksAuthorSubject'
  | 'ssr'
> &
  Pick<
    Context,
    | 'apiKeyId'
    | 'apiKeyType'
    | 'subject'
    | 'bannedUser'
    | 'impersonatedBy'
    | 'impExp'
    | 'impId'
    | 'appBlocksAuthorSubject'
    | 'ssr'
  >;
