import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit';
import { building } from '$app/environment';
import {
  isFollowableRequest,
  isNavigationRequest,
  parseCookieHeader,
  spokeFollowResponse,
  spokeForbiddenResponse,
  spokeReauthResponse,
  spokeUnavailableResponse,
  withSetCookies,
} from '@civitai/auth';
import { civitaiAppUrl } from '$lib/server/civitai-url';
import { guard, isRevoked } from '$lib/server/auth';
import { applyGrants, canAccess, resolvePermissions } from '$lib/server/access';
import { movedViewTarget } from '$lib/moved-pages';
import { loadPageAccessGrants } from '$lib/server/page-access';
import { authenticateWebhookToken, type AcceptedCredential } from '$lib/server/webhook-endpoint';
import { logAxiomError, logToAxiom } from '$lib/server/axiom';
import { callerLabel, getActorMeta } from '$lib/server/request-meta';
import { registerEmailSendRecorder } from '$lib/server/emails/send-recorder';
import { registerEmailLinkTracker } from '$lib/server/emails/link-tracker';
import {
  batchPathTier,
  reviewBatchesEnabled,
  clearedReviewCookie,
  clearedSheetCookie,
  isSheetImagePath,
  resolveHeldSession,
  resolveReviewSession,
  resolveSheetSession,
  REVIEW_SHEET_COOKIE,
  SHEET_COOKIE,
} from '$lib/server/held-sheet';

// "Back to Civitai" for a signed-in account that isn't a moderator, and where its non-page requests are sent.
// Overridable via env for non-prod hosts.
const NON_MODERATOR_REDIRECT = civitaiAppUrl();

// AUTH ADAPTER — read the Cookie header → ask the shared spoke guard → act. The guard's decision logic is
// framework-agnostic (@civitai/auth `createSpokeGuard`); only this hook is SvelteKit-specific. Runs on the
// Node runtime, so the guard can resolve the rich user via redis/the hub identity endpoint.
//
//   login     → no valid session  → redirect to this app's /api/auth/authorize, returning here afterward
//   forbidden → signed in, not mod → a page load gets "<user> can't use Moderator" with Switch account;
//               anything else is redirected to civitai.com
//   ok        → authenticated moderator → populate locals.user and continue

const SHEET_SIGN_IN_OUT_PATHS = new Set([
  '/api/held-media/auth/exchange',
  '/api/review-media/auth/exchange',
  // Sign out carries only the review cookie, which it ends.
  '/api/review-media/auth/signout',
]);

const noStore = (status: number, extra: Record<string, string> = {}) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store', ...extra } });

/**
 * A review batch route answers to its own tier's sheet cookie and nothing else: never the web session,
 * which an old app build would carry by opening the link in a browser, and never an API token.
 */
async function handleBatchRoute(
  event: Parameters<Handle>[0]['event'],
  resolve: Parameters<Handle>[0]['resolve'],
  tier: 'general' | 'held'
): Promise<Response> {
  if (!reviewBatchesEnabled()) return noStore(404);
  if (event.request.method !== 'GET' && event.request.method !== 'HEAD') return noStore(405);
  const name = tier === 'held' ? SHEET_COOKIE : REVIEW_SHEET_COOKIE;
  const cleared = tier === 'held' ? clearedSheetCookie() : clearedReviewCookie();
  const cookieHeader = event.request.headers.get('cookie') ?? '';
  const sent = cookieHeader
    .split(';')
    .filter((c) => c.includes('=') && c.slice(0, c.indexOf('=')).trim() === name);
  if (sent.length !== 1) return noStore(401);
  const token = parseCookieHeader(cookieHeader)[name];

  const session = await (tier === 'held'
    ? resolveHeldSession(token).then(
        (s) => s && { user: s.user, batches: s.batch ? [s.batch] : [], join: undefined }
      )
    : resolveReviewSession(token)
  ).catch(() => {
    console.error('[review-sheet] session lookup failed');
    return undefined;
  });
  if (session === undefined) return noStore(503);
  if (!session || !session.batches.length) return noStore(401, { 'set-cookie': cleared });

  event.locals.user = session.user;
  event.locals.heldCredential = 'sheet';
  event.locals.reviewSheet = { tier, batches: session.batches, join: session.join };
  applyGrants(await loadPageAccessGrants());
  event.locals.grants = resolvePermissions(session.user);
  return resolve(event);
}

// Public paths that must resolve without a session — the brand favicon (also prerendered at build,
// where there is no cookie) and the sign-in and sign-out routes. Everything else is gated.
const PUBLIC_PATHS = new Set([
  '/favicon.svg',
  '/logout',
  '/api/auth/authorize',
  '/api/auth/callback',
]);

/**
 * The `event` string every credential-attribution line carries. One constant so a soak query and the
 * emit below cannot drift, and so renaming it is a visible edit rather than a silently-unmatched
 * filter.
 */
export const CREDENTIAL_ATTRIBUTION_EVENT = 'webhook credential presented';

/**
 * Records WHICH inbound service credential authenticated a request — the runtime signal that made
 * dropping WEBHOOK_TOKEN from `acceptedTokens` a checkable claim rather than an inferred one, and that
 * will grade the next such removal the same way (see the header of $lib/server/webhook-endpoint).
 *
 * 🔴 EMITTED FOR EVERY ACCEPTED CLASS, NOT JUST A RETIRING ONE. Narrowing this to whichever class is
 * on its way out looks like the obvious saving — it is the thing we are waiting to stop seeing — and
 * it destroys the evidence. A zero from a single-class emitter is indistinguishable from an emitter
 * that was never deployed, never ingested, or quietly broken, so it can never license a removal. With
 * every class emitted, a non-zero count for a live class is the IN-BAND POSITIVE CONTROL standing
 * beside the retiring class's zero in the same window, proving the instrument was live when it read
 * zero. The pair is the evidence. Do not narrow this to one class.
 *
 * 🔴 A REFUSED CREDENTIAL EMITS NOTHING, and that is deliberate rather than an omission. Recording
 * refusals would mean a retired class's count could never fall to zero, so the signal that authorises
 * the next removal would be permanently stuck at "still in use". Pinned in __tests__/hooks.server.
 *
 * 🔴 NOTHING DERIVED FROM THE TOKEN'S BYTES GOES IN THE RECORD — no value, prefix, suffix, length or
 * hash. Any of those is a credential oracle on a log stream that is far more widely readable than the
 * secret store. The class NAME is the whole payload. `pathname` specifically, never `url.href` or
 * `url.search`: a refused caller may still put a token in `?token=`, so the full URL can carry a secret.
 *
 * `userAgent` and `method` are here because the migration's question is not only WHETHER the legacy
 * credential is still presented but BY WHOM — a count with no way to reach the caller cannot be acted
 * on.
 *
 * Fire-and-forget. The `try` covers a logger that throws synchronously, so attribution cannot
 * break a request.
 */
function logCredentialAttribution(
  event: Parameters<Handle>[0]['event'],
  credential: AcceptedCredential
): void {
  try {
    void logToAxiom({
      type: 'info',
      event: CREDENTIAL_ATTRIBUTION_EVENT,
      credential,
      path: event.url.pathname,
      method: event.request.method,
      userAgent: event.request.headers.get('user-agent'),
      payload:
        credential === 'MOD_CASES_READ_TOKEN'
          ? { ip: getActorMeta(event).ip, caller: callerLabel(event.request) }
          : undefined,
    });
  } catch {
    /* see above: a logging fault must not surface as a failed moderation call */
  }
}

// Boot has no session, so no scan can resume here. Releasing this host's dead leases lets runs resume on
// the next Test sets page load instead of after the lease goes stale.
export const init: ServerInit = async () => {
  // The server listens only after init settles, so the first request finds the session store connected.
  if (!building) await isRevoked.warm();
  // Every send this app makes is a send row in the main app's emailEvents, through its internal route.
  registerEmailSendRecorder();
  // Its links to the main app go out tracked, signed by the main app (its internal route).
  registerEmailLinkTracker();
  try {
    const { releaseLeasesAtBoot } = await import('$lib/server/text-scan-tests/deps');
    await releaseLeasesAtBoot();
  } catch (error) {
    void logAxiomError(error, { event: 'text-scan test run lease release failed' });
  }
};

export const handle: Handle = async ({ event, resolve }) => {
  if (PUBLIC_PATHS.has(event.url.pathname)) return resolve(event);
  // The sheets' sign-in and sign-out carry no web session. A batch route answers to its tier's sheet
  // cookie alone. The held cookie also stands in for the web session on the held image route, only
  // when there is no valid web session. Outside these routes and sign-in/out, both are ignored.
  if (SHEET_SIGN_IN_OUT_PATHS.has(event.url.pathname) && event.request.method === 'POST')
    return resolve(event);
  const batchTier = batchPathTier(event.url.pathname);
  if (batchTier) return handleBatchRoute(event, resolve, batchTier);
  // An /api/* request presenting a credential of its own is verified HERE and never redirected to the hub
  // login — a script needs a status code, not an HTML login page. Verifying in the hook means an invalid
  // token cannot reach a handler at all; WebhookEndpoint then decides which endpoints accept a verified
  // one. `user` is deliberately left unset: there is nobody behind a token, so nothing reached this way
  // can attribute a write.
  if (event.url.pathname.startsWith('/api/')) {
    const token = authenticateWebhookToken(event);
    // Branch on the tag and nothing else — `refused` carries a Response, and a Response is an object,
    // so an `instanceof`/`typeof` discriminator would silently start mis-sorting the moment another
    // object-shaped member is added.
    if (token.kind === 'refused') return token.response;
    if (token.kind === 'authenticated') {
      logCredentialAttribution(event, token.credential);
      // Each scoped class gets its own value: 'cases' is admitted only by /api/mod/[action], and each
      // other scoped value only by its own define*Endpoint wrapper.
      event.locals.tokenClient =
        token.credential === 'MOD_CASES_TOKEN'
          ? 'cases'
          : token.credential === 'MOD_CASES_READ_TOKEN'
          ? 'cases-read'
          : token.credential === 'MOD_CASE_DETAIL_TOKEN'
          ? 'case-detail'
          : token.credential === 'MOD_CASE_ACT_TOKEN'
          ? 'case-act'
          : token.credential === 'MOD_REQUESTS_TOKEN'
          ? 'mod-requests'
          : 'webhook';
      event.locals.tokenCredential = token.credential;
      event.locals.grants = {};
      return resolve(event);
    }
  }

  const cookieHeader = event.request.headers.get('cookie') ?? '';
  const sheetToken = parseCookieHeader(cookieHeader)[SHEET_COOKIE];
  let webSession: Awaited<ReturnType<typeof guard.check>> | undefined;
  if (
    sheetToken !== undefined &&
    isSheetImagePath(event.url.pathname) &&
    (event.request.method === 'GET' || event.request.method === 'HEAD')
  ) {
    webSession = await guard.check(cookieHeader, event.url.href, {
      navigation: isNavigationRequest(event.request),
      document: isFollowableRequest(event.request),
    });
  }
  if (webSession?.status === 'follow') return spokeFollowResponse(webSession);
  // A signed-in account that may not use this app never falls back to a sheet cookie.
  if (webSession?.status === 'forbidden') {
    console.warn('[held-sheet] sheet cookie refused beside a non-moderator session');
    void logToAxiom({
      name: 'held-sheet-refused-beside-session',
      type: 'warning',
      userId: webSession.user.id,
    });
    return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  }
  if (
    webSession &&
    (webSession.status === 'unavailable' ||
      (webSession.status !== 'ok' && webSession.reason === 'unavailable'))
  ) {
    // The web session could not be resolved right now, so whether one exists is unknown: answer from
    // neither, and keep the sheet cookie for when it can be.
    return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  // Only a missing or invalid web session falls back to the sheet. `host-cookie` is a real web
  // session, so it takes the usual redirect below.
  if (
    webSession &&
    webSession.status !== 'ok' &&
    (webSession.reason === 'no-session' || webSession.reason === 'invalid')
  ) {
    // Two sheet cookies (one set from elsewhere on the domain) answer as an invalid session.
    // Counted by the parser's own rule: the name before the first '=', trimmed.
    const sheetCookies = cookieHeader
      .split(';')
      .filter((c) => c.includes('=') && c.slice(0, c.indexOf('=')).trim() === SHEET_COOKIE);
    if (sheetCookies.length > 1)
      console.warn('[held-sheet] duplicate sheet cookies refused', { count: sheetCookies.length });
    const user =
      sheetCookies.length > 1
        ? null
        : await resolveSheetSession(sheetToken).catch(() => {
            console.error('[held-sheet] session lookup failed');
            return undefined;
          });
    if (user === undefined)
      return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
    if (!user)
      return new Response(null, {
        status: 401,
        headers: { 'cache-control': 'no-store', 'set-cookie': clearedSheetCookie() },
      });
    event.locals.user = user;
    event.locals.heldCredential = 'sheet';
    applyGrants(await loadPageAccessGrants());
    event.locals.grants = resolvePermissions(user);
    return resolve(event);
  }
  const result =
    webSession ??
    (await guard.check(cookieHeader, event.url.href, {
      navigation: isNavigationRequest(event.request),
      document: isFollowableRequest(event.request),
    }));

  switch (result.status) {
    case 'ok':
      break;
    case 'follow':
      return spokeFollowResponse(result);
    case 'unavailable':
      return spokeUnavailableResponse();
    case 'login':
      return new Response(null, { status: 302, headers: { location: result.redirect } });
    case 'reauth':
      return spokeReauthResponse(result.authorize);
    case 'forbidden':
      return spokeForbiddenResponse(event.request, {
        appName: 'Moderator',
        username: result.user.username,
        backUrl: NON_MODERATOR_REDIRECT,
      });
    default: {
      const unhandled: never = result;
      return unhandled;
    }
  }

  event.locals.user = result.user;

  applyGrants(await loadPageAccessGrants());
  // After applyGrants, never before: the resolver reads the store it just populated.
  event.locals.grants = resolvePermissions(result.user);

  const moved = movedViewTarget(event.url);
  if (moved) {
    return withSetCookies(
      new Response(null, { status: 307, headers: { location: moved } }),
      result.setCookies
    );
  }

  // Global role-tier gate — one place covering loads, actions, and endpoints. Keyed on the concrete
  // pathname (not route.id) so a dynamic route like /images/[slug] gates per-slug: /images/csam →
  // senior, /images/minor → staff. canAccess's prefix match resolves `__data.json` data requests and
  // sub-path endpoints to the right nav entry too. The `route.id &&` guard keeps static assets ungated.
  // A matched route above the user's tier bounces to the dashboard; unmatched routes fall through to 404.
  // `/api/*` endpoints are exempt: they aren't NAVIGATION paths (canAccess would deny them), they're
  // already moderator-authenticated by the guard above, and any that need a finer tier self-check.
  if (
    event.route.id &&
    !event.url.pathname.startsWith('/api/') &&
    !canAccess(result.user, event.url.pathname)
  ) {
    // Says WHY on arrival. A bare bounce is indistinguishable from the page being broken — it was
    // reported as "bulk image manager tosses you back to dashboard" by a moderator who simply had no
    // grant for it, and there was nothing on screen that could have told them otherwise.
    // The query string rides along so the dashboard can link back to exactly what was asked for.
    const denied = `/?denied=${encodeURIComponent(event.url.pathname + event.url.search)}`;
    return withSetCookies(
      new Response(null, { status: 303, headers: { location: denied } }),
      result.setCookies
    );
  }

  return withSetCookies(await resolve(event), result.setCookies);
};

// Without this, an uncaught throw anywhere in a load, action or endpoint is a 500 page and a stack on pod
// stdout — which is why "it errors but the action went through" could be reported for a week without
// anyone being able to say which action or why. Logged with the route rather than the raw URL: `route.id`
// is the template (`/reports/[slug]`), so failures group instead of scattering across every id, and it
// cannot carry whatever a moderator typed into a lookup box.
//
// `getClientAddress()` is deliberately not read here — it throws when there is no address to give, which
// inside the error handler would replace the real fault with a second one.
export const handleError: HandleServerError = ({ error, event, status, message }) => {
  void logAxiomError(error, {
    event: 'unhandled server error',
    route: event.route.id,
    method: event.request.method,
    status,
    // The action a form posted to (`?/setStatus`), which is the part of the URL that says WHICH verb
    // failed. Named separately because SvelteKit keeps it in the query string, not the path.
    action: [...event.url.searchParams.keys()].find((k) => k.startsWith('/')) ?? null,
    userId: event.locals.user?.id ?? null,
  });
  // What the moderator sees. Deliberately not `error.message` — these throws carry query text and
  // internal detail, and the operator can do nothing with either.
  return { message: message || 'Internal Error' };
};
