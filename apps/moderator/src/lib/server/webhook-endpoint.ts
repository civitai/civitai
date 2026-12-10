import { timingSafeEqual } from 'node:crypto';
import { error, type RequestEvent } from '@sveltejs/kit';
import { CASE_ACTIONS, MOD_ACTION, type ModActionName } from '@civitai/moderation';
import { env } from '$env/dynamic/private';
import { logAxiomError } from './axiom';

// WEBHOOK ENDPOINTS — the spoke's equivalent of the main app's WebhookEndpoint
// (src/server/utils/endpoint-helpers.ts). Wrap any `/api/*` handler to make it callable by a service
// holding an accepted service token instead of by a signed-in moderator:
//
//   export const POST = WebhookEndpoint(async (event) => ok(await doTheThing()));
//
// The token is read from `?token=` (what the main app sends) or `Authorization: Bearer` (what
// @civitai/moderation sends); either works, except for the credentials in BEARER_ONLY.
//
// The token is VERIFIED in hooks.server.ts, not here: the hook can check it without knowing which
// endpoint the request is for, and an invalid token is refused before any handler runs. This wrapper
// asserts the hook's verdict, which is what makes an endpoint token-callable — an unwrapped endpoint
// refuses a token even when the token is valid.
//
// There is NO USER behind the token. `locals.user` is deliberately never populated here, so anything
// reached this way cannot attribute a write — which is what keeps `human_judgement` human-only.
//
// ACCEPTED_CREDENTIALS lists what is accepted inbound, and CREDENTIAL_SCOPE where each is accepted:
// `credentialMay` is the one answer to "may this credential make this request", asked by the hook to
// pick the candidates and again by every token-callable endpoint wrapper. Outside its scope a credential
// is an unknown token and gets the 401. MOD_INBOUND_TOKEN is inbound-only — this app never presents it
// outbound — which is what lets a service that only calls IN hold something narrower than the shared
// token it used to need.
//
// 🔴 WEBHOOK_TOKEN IS NO LONGER ACCEPTED INBOUND, AND IS STILL REQUIRED. Those are two different
// facts and collapsing them breaks this app. It was dropped from `acceptedTokens` once the runtime
// signal below showed no caller presenting it inbound. It remains SET, and four services here present
// it OUTBOUND to the main app (kono.ts, search-index.ts, training-moderation.service.ts,
// user-actions.service.ts) — two of which degrade by WARNING rather than failing, so unsetting the
// variable goes QUIET rather than loud. Do not "finish the migration" by removing it.
//
// 🔴 HOW THAT REMOVAL WAS GRADED — recorded because the same standard applies to the next one, and
// because the obvious shortcut is wrong. Every token-authenticated request logs which credential class
// matched (`webhook credential presented`, emitted from hooks.server.ts). The verdict needs BOTH
// numbers over one window: a ZERO for the retiring class is evidence only beside a NON-ZERO count for
// a live one in the SAME window, which is the in-band positive control proving the emit path was live
// and ingesting at the moment the zero was read. Without the pair, "nobody presents it any more" and
// "the log line never shipped, or stopped being ingested" are the identical observation. That is why
// the emit covers EVERY class rather than just a retiring one.
//
// 🔴 AND THE WINDOW MUST HAVE EXERCISED THE CALLERS. A window in which some inbound path never ran
// carries no evidence about that path — no calls and no legacy credential look the same from the
// count. The removal waited for a window in which every inbound caller had actually called, including
// the main app's own delegated moderation actions, which are human-driven and can be quiet for hours.
//
// The no-early-exit guard in `__tests__/webhook-endpoint-timing.test.ts` covers this loop.
//
// Operational rationale for the split lives in the private infra repo, not here.

/**
 * The 401 body, shared by the hook and by both endpoint wrappers. One constant because all three
 * must say the same thing: this PR had to edit the literal in three places, which is the tell.
 *
 * Deliberately does NOT name a variable. Which credentials a deployment accepts is a deployment
 * detail, and the caller does not need it to fix a bad token.
 */
export const SEND_A_TOKEN =
  'Send a valid service token as `?token=` or `Authorization: Bearer <token>`.';

function bearerToken(request: Request): Buffer {
  const header = (request.headers.get('authorization') ?? '').trim();
  const scheme = header.slice(0, 7).toLowerCase();
  return Buffer.from(scheme === 'bearer ' ? header.slice(7).trim() : '');
}

function presentedToken(event: { url: URL; request: Request }): Buffer {
  const query = event.url.searchParams.get('token');
  if (query) return Buffer.from(query.trim());
  return bearerToken(event.request);
}

/**
 * The credential VARIABLE NAMES this app accepts inbound, in the order the match loop resolves a shared
 * value: the general credential first, the scoped ones last.
 *
 * The ordering decides which name a request carries when a deployment sets two variables to the SAME
 * value: the match loop below is last-match-wins. The scoped classes are last, so a shared value resolves
 * to the NARROWER scope and the general endpoints refuse it: a misconfiguration fails closed rather than
 * widening a scoped credential. It is also the order the 503 body lists them in. A Bearer-only credential's
 * value shared with any other class never reaches the loop: `acceptedTokens` drops it.
 *
 * A credential class is a variable NAME, never a value. Nothing derived from a token's bytes — not a
 * prefix, a length, or a hash — may leave this module.
 */
export const ACCEPTED_CREDENTIALS = [
  'MOD_INBOUND_TOKEN',
  'MOD_CASES_TOKEN',
  'KNIGHTS_TAG_REVIEW_TOKEN',
  'MOD_CASES_READ_TOKEN',
  'MOD_CASE_DETAIL_TOKEN',
  'XGUARD_INBOUND_TOKEN',
] as const;

export type AcceptedCredential = (typeof ACCEPTED_CREDENTIALS)[number];

/** The mod actions MOD_INBOUND_TOKEN may call: the main app's own. */
export const INBOUND_ACTIONS: ReadonlySet<ModActionName> = new Set([
  MOD_ACTION.imageModerate,
  MOD_ACTION.abuseReport,
  MOD_ACTION.relabelBuildBatch,
  MOD_ACTION.v3LabHashPurge,
  MOD_ACTION.feedbackTriage,
  MOD_ACTION.blocklistAdd,
  MOD_ACTION.blocklistRemove,
]);

/** Where a credential is accepted: these methods (any, when absent) on these exact paths or under
 *  these prefixes. A path no credential lists, such as `/api/whoami`, takes no token at all. */
type Scope = {
  methods?: readonly string[];
  paths?: readonly string[];
  prefixes?: readonly string[];
};

const modActionPaths = (actions: Iterable<ModActionName>) =>
  [...actions].map((action) => `/api/mod/${action}`);

export const CREDENTIAL_SCOPE: Record<AcceptedCredential, Scope> = {
  MOD_INBOUND_TOKEN: { methods: ['POST'], paths: modActionPaths(INBOUND_ACTIONS) },
  MOD_CASES_TOKEN: { methods: ['POST'], paths: modActionPaths(CASE_ACTIONS) },
  KNIGHTS_TAG_REVIEW_TOKEN: { methods: ['POST'], paths: ['/api/mod/image-tag-moderate'] },
  MOD_CASES_READ_TOKEN: { methods: ['GET'], paths: ['/api/cases/feed'] },
  MOD_CASE_DETAIL_TOKEN: { methods: ['POST'], paths: ['/api/cases/detail'] },
  XGUARD_INBOUND_TOKEN: { paths: ['/api/scan-labels/quota'], prefixes: ['/api/xguard/'] },
};

/** May `credential` make this request? The one scope decision, for the hook and every wrapper. */
export function credentialMay(
  credential: AcceptedCredential,
  request: { method: string; path: string }
): boolean {
  const { methods, paths = [], prefixes = [] } = CREDENTIAL_SCOPE[credential];
  if (methods && !methods.includes(request.method.toUpperCase())) return false;
  return paths.includes(request.path) || prefixes.some((p) => request.path.startsWith(p));
}

/** Whether the credential the hook verified may make THIS request. */
export function tokenMay(event: { locals: App.Locals; request: Request; url: URL }): boolean {
  const credential = event.locals.tokenCredential;
  return (
    credential !== undefined &&
    credentialMay(credential, { method: event.request.method, path: event.url.pathname })
  );
}

// A request carrying `?token=` as well as a header is refused on these credentials' scope.
const BEARER_ONLY: ReadonlySet<AcceptedCredential> = new Set([
  'MOD_CASES_READ_TOKEN',
  'MOD_CASE_DETAIL_TOKEN',
  'XGUARD_INBOUND_TOKEN',
]);

type RequestLine = { method: string; path: string };

/** One accepted credential: the class that identifies it, and the bytes to compare against. */
type AcceptedToken = { credential: AcceptedCredential; secret: Buffer };

/**
 * The credentials this deployment accepts inbound, as comparable buffers LABELLED with the class they
 * came from. The label is what makes the migration checkable at runtime — see the header.
 *
 * Trimmed to match what a caller sends: a secret injected with a trailing newline would otherwise
 * differ in length from the byte-identical token a caller presents, and every request would 401
 * blaming the caller.
 *
 * 🔴 EMPTY IS NOT CONFIGURED. A variable that is set but blank is dropped rather than accepted, so a
 * caller presenting `?token=` with no value cannot match it — without this filter, blanking the
 * secret would turn every wrapped endpoint into an open one, which is the opposite of the
 * fail-closed behaviour the 503 below exists to provide.
 */
function acceptedTokens(request: RequestLine): AcceptedToken[] {
  // Read by literal property rather than `env[credential]`: `$env/dynamic/private` is the deployment
  // surface, and a literal keeps each variable greppable from the manifests that inject it. The
  // Record type is what forces this map to grow when ACCEPTED_CREDENTIALS does — adding a name there
  // and forgetting to read it here is a type error, not a credential that silently never matches.
  const values: Record<AcceptedCredential, string | undefined> = {
    MOD_INBOUND_TOKEN: env.MOD_INBOUND_TOKEN,
    MOD_CASES_TOKEN: env.MOD_CASES_TOKEN,
    KNIGHTS_TAG_REVIEW_TOKEN: env.KNIGHTS_TAG_REVIEW_TOKEN,
    MOD_CASES_READ_TOKEN: env.MOD_CASES_READ_TOKEN,
    MOD_CASE_DETAIL_TOKEN: env.MOD_CASE_DETAIL_TOKEN,
    XGUARD_INBOUND_TOKEN: env.XGUARD_INBOUND_TOKEN,
  };
  const valueOf = (credential: AcceptedCredential) => (values[credential] ?? '').trim();
  return inScope(request)
    .map((credential) => ({ credential, value: valueOf(credential) }))
    .filter(({ value }) => value.length > 0)
    .filter(({ credential, value }) => {
      if (!BEARER_ONLY.has(credential)) return true;
      const shared = ACCEPTED_CREDENTIALS.filter((c) => c !== credential && valueOf(c) === value);
      if (shared.length === 0) return true;
      void logAxiomError(new Error(`${credential} shares its value with ${shared.join(', ')}`), {
        event: 'webhook credential unconfigured',
        credential,
      });
      return false;
    })
    .map(({ credential, value }) => ({ credential, secret: Buffer.from(value) }));
}

const inScope = (request: RequestLine) =>
  ACCEPTED_CREDENTIALS.filter((credential) => credentialMay(credential, request));

/**
 * The verdict `authenticateWebhookToken` produces, tagged with an explicit `kind`.
 *
 * 🔴 The tag is the point. A `Response` is an object, so discriminating a union that carries one by
 * `instanceof` or `typeof x === 'object'` is a foot-gun the moment another object-shaped member is
 * added; every caller must branch on `kind` and nothing else.
 *
 * `none`          — no credential presented; fall through to the session guard.
 * `refused`       — a credential was presented and refused; answer with `response`. Returned rather than
 *                   thrown so a script gets JSON: an `error()` from the hook renders the HTML error page.
 * `authenticated` — verified, and `credential` names WHICH class matched.
 */
export type WebhookAuthResult =
  | { kind: 'none' }
  | { kind: 'refused'; response: Response }
  | { kind: 'authenticated'; credential: AcceptedCredential };

/** Called from hooks.server.ts for every `/api/*` request. */
export function authenticateWebhookToken(event: { url: URL; request: Request }): WebhookAuthResult {
  if (!event.url.searchParams.has('token') && !event.request.headers.has('authorization'))
    return { kind: 'none' };

  const request = { method: event.request.method, path: event.url.pathname };
  // No credential is accepted on this request at all: a token here is refused like a wrong one.
  if (inScope(request).length === 0)
    return { kind: 'refused', response: Response.json({ message: SEND_A_TOKEN }, { status: 401 }) };

  const accepted = acceptedTokens(request);
  // Fails CLOSED — with NO secret configured every wrapped endpoint is unreachable rather than
  // unguarded. 503 rather than 401 so an operator reading logs sees a deployment problem, not a caller
  // with a bad token. Either class alone is a configuration (only MOD_INBOUND_TOKEN: no public
  // intake; only MOD_CASES_TOKEN: no moderation actions).
  if (accepted.length === 0) {
    // Names the classes accepted on this path, derived from the list itself so the two cannot drift.
    const candidates = inScope(request);
    const names = candidates.join(' nor ');
    const message =
      candidates.length > 1
        ? `Neither ${names} is configured on this deployment.`
        : `${names} is not configured on this deployment.`;
    return {
      kind: 'refused',
      response: Response.json({ message }, { status: 503 }),
    };
  }

  if (
    inScope(request).some((c) => BEARER_ONLY.has(c)) &&
    event.url.searchParams.has('token') &&
    event.request.headers.has('authorization')
  )
    return { kind: 'refused', response: Response.json({ message: SEND_A_TOKEN }, { status: 401 }) };

  const provided = presentedToken(event);
  const bearer = bearerToken(event.request);
  // Every candidate is compared with no early exit on a match, so WHICH credential matched is not
  // revealed by how long the comparison takes. (It does not hide how many candidates share the
  // presented token's LENGTH — that is not a property being claimed here.) Length is checked first
  // because timingSafeEqual THROWS on a length mismatch; that leaks only the length, not the secret.
  //
  // 🔴 Recording WHICH candidate matched must not reintroduce that signal: this is the same single
  // assignment the boolean flag used to be, in the same branch, with no `break` and no `else`. Do not
  // add either.
  //
  // No `else` also means LAST MATCH WINS: a deployment holding the same value in two variables
  // attributes to the later, narrower class. One shared value is indistinguishable on the wire,
  // and resolving it to the narrower scope fails closed (the general endpoints then refuse it).
  let matched: AcceptedCredential | null = null;
  for (const candidate of accepted) {
    const presented = BEARER_ONLY.has(candidate.credential) ? bearer : provided;
    if (
      presented.length === candidate.secret.length &&
      timingSafeEqual(presented, candidate.secret)
    )
      matched = candidate.credential;
  }

  if (matched === null)
    return { kind: 'refused', response: Response.json({ message: SEND_A_TOKEN }, { status: 401 }) };

  return { kind: 'authenticated', credential: matched };
}

// Generic over the event so a route's own `RequestHandler` type survives the wrap — otherwise `params`
// widens to `Partial<Record<string, string>>` and every `params.id` becomes possibly-undefined.
export function WebhookEndpoint<E extends RequestEvent, R>(
  handler: (event: E) => R
): (event: E) => R {
  return (event) => {
    // The hook already verified the token; this re-asks `credentialMay` for THIS request. A signed-in
    // moderator hitting it is refused too — like the main app's WebhookEndpoint, these are service
    // endpoints, and there is no user behind one.
    if (!tokenMay(event)) error(401, SEND_A_TOKEN);
    return handler(event);
  };
}
