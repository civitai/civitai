// Prometheus metrics for the auth hub. This is the hub's FIRST metrics endpoint — before this, the
// Grafana dashboard was entirely LogQL-derived. The counters here let those panels move off logs.
//
// Cardinality discipline: labels are bounded, low-cardinality enums ONLY. NEVER put userId / email / IP
// (or any unbounded value) in a label — that would blow up the time-series count and the scrape payload.
//
// All counters are registered at module load with their full label sets pre-declared, so they export `0`
// before the first increment (no "metric appears only after the first event" gaps in dashboards).

import { Registry, collectDefaultMetrics, Counter, Gauge } from 'prom-client';
import { env } from '$env/dynamic/private';

// Single default registry for the whole process. `register.metrics()` (in the /metrics route) serializes
// everything registered here.
export const register = new Registry();

// Node process / heap / event-loop / GC metrics (process_*, nodejs_*). Cheap, scraped on demand.
collectDefaultMetrics({ register });

/** Successful logins, by login provider (oauth provider id, or 'email' for the magic-link flow). */
export const loginsTotal = new Counter({
  name: 'hub_logins_total',
  help: 'Successful hub logins (standard login/signup path), labeled by provider.',
  labelNames: ['provider'] as const,
  registers: [register],
});

/** OAuth audit events, by event type (the audit-log `type` with dots→underscores, e.g. token_issued). */
export const oauthEventsTotal = new Counter({
  name: 'hub_oauth_events_total',
  help: 'OAuth audit events emitted by the hub, labeled by event type.',
  labelNames: ['type'] as const,
  registers: [register],
});

/** Email magic-link send failures (token creation / email-send threw and was caught). */
export const emailLoginFailuresTotal = new Counter({
  name: 'hub_email_login_failures_total',
  help: 'Email magic-link login failures (send/token error caught in the login action).',
  registers: [register],
});

/**
 * Signups refused because the email domain is blocklisted, by which half of the gate refused.
 * Without this the gate is unobservable: a refusal increments nothing else (`loginsTotal` is past
 * the OAuth throw, `emailLoginFailuresTotal` counts only server errors), so nobody could tell a gate
 * that fired ten thousand times from one that never fired, or measure the false-positive rate the
 * change was justified with.
 */
export const blockedEmailDomainSignupsTotal = new Counter({
  name: 'hub_blocked_email_domain_signups_total',
  help: 'Signups refused because the email domain is on the blocklist, labeled by login path.',
  labelNames: ['path'] as const,
  registers: [register],
});

/**
 * The email sign-up confirm step, by funnel step:
 *   sent_to_confirm — a magic link for an address with no account was sent on to the confirm page
 *   created         — the confirm page created the account (after its captcha, when one is required)
 * `created` well below `sent_to_confirm` is people stopped at the captcha; the confirm step's own
 * captcha outcomes are `hub_captcha_verifications_total{flow="confirm"}`.
 */
export const EMAIL_SIGNUP_CONFIRM_STEPS = ['sent_to_confirm', 'created'] as const;
export type EmailSignupConfirmStep = (typeof EMAIL_SIGNUP_CONFIRM_STEPS)[number];
export const emailSignupConfirmTotal = new Counter({
  name: 'hub_email_signup_confirm_total',
  help: 'Email sign-ups through the confirm step, labeled by funnel step (sent_to_confirm|created).',
  labelNames: ['step'] as const,
  registers: [register],
});
for (const step of EMAIL_SIGNUP_CONFIRM_STEPS) emailSignupConfirmTotal.inc({ step }, 0);

/** Which page asked for a captcha verification: the login page, or the email sign-up confirm step. */
export type CaptchaFlow = 'login' | 'confirm';

/**
 * Turnstile captcha verification outcomes, by result, by which widget produced the token, and by
 * which page asked (`flow`). Not counted when captcha is disabled.
 *
 * `mode` and `flow` must be supplied on EVERY inc, `success` included: prom-client silently emits a
 * series with the label absent rather than throwing, so an omission is invisible until the query
 * returns nothing.
 *
 * Read `mode` as CORROBORATED only on `success` — there it required a token that verified against
 * that widget's secret. On a reject it is the client's own claim about which widget it was using, so
 * `no_token{mode="managed"}` says a submit ASSERTED the fallback, not that the fallback ever rendered.
 */
export const captchaVerificationsTotal = new Counter({
  name: 'hub_captcha_verifications_total',
  help: 'Turnstile captcha verifications by result (success / reject reason), widget mode and flow.',
  labelNames: ['result', 'mode', 'flow'] as const,
  registers: [register],
});

/**
 * First-party sign-in origins that matched a registry entry (`'always'` for a dev always-trust host), by
 * call site and scheme. Counted on the origin match, before the caller checks client_id. `entry` is the
 * row's domain, never the request host, so label cardinality stays bounded by the registry.
 */
export const firstPartyOriginTotal = new Counter({
  name: 'hub_first_party_origin_total',
  help: 'First-party sign-in origins that matched a registry entry, labeled by entry, call site and scheme.',
  labelNames: ['entry', 'use', 'scheme'] as const,
  registers: [register],
});

/** Unhandled errors surfaced to the SvelteKit handleError hook. */
export const unhandledErrorsTotal = new Counter({
  name: 'hub_unhandled_errors_total',
  help: 'Unhandled server errors caught by the SvelteKit handleError hook.',
  registers: [register],
});

// Every failure mode of the cross-domain hand-off (pending-authz.ts, ClickUp 868kxch09) is SILENT: it falls
// back to writing the hub session, so a broken deploy still logs people in. Read these together — `issued`
// should track `matched`; `fell_back` climbing, or `matched` lagging `issued`, means the bug is back.

/**
 * Outcome of a cross-domain login's attempt to withhold the hub session.
 *   issued     — record stored, hub session withheld (the fix working)
 *   fell_back  — record could not be stored (no redis / redis error); hub session written as before
 */
export const crossDomainHandoffTotal = new Counter({
  name: 'hub_cross_domain_handoff_total',
  help: 'Cross-domain login hand-off attempts, by outcome.',
  labelNames: ['outcome'] as const,
  registers: [register],
});

export const accountChooserTotal = new Counter({
  name: 'hub_account_chooser_total',
  help: 'Account chooser picks and their use at /authorize, by outcome.',
  labelNames: ['outcome'] as const,
  registers: [register],
});

/**
 * Outcome of consuming that record at /api/auth/oauth/authorize.
 *   matched          — record spent; the authorization uses the freshly authenticated identity
 *   domain_mismatch  — record belongs to a different spoke family; left alone, session used instead
 *   absent           — no usable record (expired, corrupt)
 *   spent            — record already claimed by a concurrent or repeated request; no authorizing user
 *   store_error      — cookie present but redis unavailable or erroring; no authorizing user, sign-in again
 * A `matched` count well below `issued` means records are being minted and never redeemed — the hop is
 * broken (cookie not arriving, or the domains disagree), and every one of those logins silently re-pointed
 * civitai.com.
 */
export const crossDomainHandoffConsumeTotal = new Counter({
  name: 'hub_cross_domain_handoff_consume_total',
  help: 'Cross-domain hand-off record consumption at /authorize, by outcome.',
  labelNames: ['outcome'] as const,
  registers: [register],
});

/**
 * Service-to-service calls to the session routes, by route, caller shape (see `CallerShape`) and HTTP status.
 * Callers move from the session-as-credential shapes to `internal` one deploy at a time; this is how the
 * remaining ones are found.
 */
export const authS2sRequestsTotal = new Counter({
  name: 'auth_s2s_requests_total',
  help: 'Calls to the hub session routes, labeled by route, caller shape and HTTP status.',
  labelNames: ['route', 'shape', 'result'] as const,
  registers: [register],
});

/**
 * 1 when the hub holds a caller credential to compare against. Every other app reports the same gauge from
 * its own `/api/auth/internal-ping` probe, so a 0 anywhere names the app whose credential disagrees.
 */
export const authInternalParity = new Gauge({
  name: 'auth_internal_parity',
  help: "1 when this app's service credential is accepted by the hub, 0 when it is not.",
  labelNames: ['app'] as const,
  registers: [register],
  collect() {
    this.set({ app: 'hub' }, env.AUTH_INTERNAL_TOKEN ? 1 : 0);
  },
});

/**
 * Session revocation checks that failed open (the token was treated as not revoked) because the shared session
 * store errored or did not answer within the read deadline, by reason. A sustained rise means sign-outs and bans
 * are not being enforced on the hub while the store is unhealthy.
 */
export const hubRevocationFailOpenTotal = new Counter({
  name: 'hub_revocation_failopen_total',
  help: 'Hub session revocation checks that failed open, labeled by reason (timeout|error).',
  labelNames: ['reason'] as const,
  registers: [register],
});

/**
 * Session revocation checks whose store read failed but which still refused the session, because a revocation
 * marker the hub had already read applied, by reason. Disjoint from hub_revocation_failopen_total: a failed read
 * lands in exactly one of the two.
 */
export const hubRevocationDeniedCachedTotal = new Counter({
  name: 'hub_revocation_denied_cached_total',
  help:
    'Hub session revocation checks that failed to read the store but refused the session from a revocation ' +
    'marker already read, labeled by reason (timeout|error).',
  labelNames: ['reason'] as const,
  registers: [register],
});

/** Outcomes of the recipe runner grant (`urn:civitai:grant:runner`, oauth/runner-grant.ts). */
export const RUNNER_GRANT_OUTCOMES = [
  'issued',
  'invalid_request',
  'client_auth_failed',
  'not_enabled',
  'miss',
  'not_usable',
  'rate_limited',
  'unavailable',
] as const;
export type RunnerGrantOutcome = (typeof RUNNER_GRANT_OUTCOMES)[number];

/**
 * Recipe runner grant requests, by outcome. `miss` is a request from an enabled runner client whose
 * authorization id and handle do not belong together; `not_usable` is a matching pair whose
 * authorization, consent or user refuses it; a rise in it, or in `rate_limited`, is the signal to look
 * at the `runner_grant.*` audit events (client, user and authorization per request).
 */
export const runnerGrantTotal = new Counter({
  name: 'hub_runner_grant_total',
  help: 'Recipe runner grant requests, labeled by outcome.',
  labelNames: ['outcome'] as const,
  registers: [register],
});
for (const outcome of RUNNER_GRANT_OUTCOMES) runnerGrantTotal.inc({ outcome }, 0);

/**
 * Session-user records refused because their id is not the one asked for, by where the
 * record was found: `cache` (the shared session cache), `database` (the user row read to produce one) or `mint`
 * (a record checked after it was produced, up to signing a session for it). `moderator` is whether the refused
 * record is a moderator's.
 */
export const SESSION_ID_MISMATCH_SOURCES = ['cache', 'database', 'mint'] as const;
export type SessionIdMismatchSource = (typeof SESSION_ID_MISMATCH_SOURCES)[number];
export const sessionIdMismatchTotal = new Counter({
  name: 'civitai_session_id_mismatch_total',
  help: 'Session-user records refused for not matching the requested id, labeled by source and moderator.',
  labelNames: ['source', 'moderator'] as const,
  registers: [register],
});
for (const source of SESSION_ID_MISMATCH_SOURCES) {
  for (const moderator of ['true', 'false']) sessionIdMismatchTotal.inc({ source, moderator }, 0);
}
