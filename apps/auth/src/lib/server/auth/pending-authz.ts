import { randomUUID } from 'crypto';
import type { Cookies } from '@sveltejs/kit';
import { cookiePrefix, familyId, isSecureCookie, type SessionClaims } from '@civitai/auth';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import { evalSys, getSysRedis } from '../redis';
import { registrableDomainOfUrl } from './domain';
import {
  accountChooserTotal,
  crossDomainHandoffTotal,
  crossDomainHandoffConsumeTotal,
} from '../metrics';
import { sessions } from './registry';
import { isUnconfirmedSession } from './unconfirmed-session';

// PENDING AUTHORIZATION IDENTITY — the hub's answer to "who is this login for?" when writing the hub's own
// session cookie would be wrong.
//
// The hub's `civ-token` is Domain=`.civitai.com`, which is ALSO civitai.com's session cookie (same name, same
// scope — RFC 6265 treats `civitai.com` and `.civitai.com` as one slot). So a login the user performs in order
// to reach a spoke on a DIFFERENT registrable domain — civitai.red — silently re-pointed civitai.com to that
// account. Switching back on .red then used the seamless device switch, which never touches the hub cookie, so
// .com stayed on the other account. That asymmetry is the bug (ClickUp 868kxch09, report 2).
//
// /api/auth/oauth/authorize needs an authenticated user on the hop AFTER the login callback in order to issue
// the code, and it reads `locals.user` from the session cookie — which is exactly the coupling. This module is
// the narrow alternative: an opaque, single-use, short-lived id in a PATH-SCOPED cookie that only
// /api/auth/oauth/authorize ever receives, backed by a sysRedis record bound to the spoke's registrable domain.
//
// Deliberately OPAQUE, not a signed token: a signed token carrying a user id is a bearer credential, and the
// shared verifier only refuses `purpose: 'swap'` — a new purpose would be accepted as a session if it ever
// reached the `civ-token` slot. An opaque id has nothing to replay; it is meaningless without the redis record.

// Hub-local by design: no spoke may read this, so unlike `civ-token`/`civ-device` the name is NOT a shared
// contract in @civitai/auth. Only the `__Secure-` prefix rule is shared, so dev and prod agree.
const COOKIE = `${cookiePrefix(isSecureCookie())}civ-pending`;
// An account pick has its own name, so a pick (or clearing one) never touches a sign-in hand-off in flight.
const PICK_COOKIE = `${cookiePrefix(isSecureCookie())}civ-pick`;
// The whole lifetime is one redirect hop (login callback -> /authorize). Short enough that an abandoned login
// leaves nothing usable, long enough to absorb a slow redirect.
const TTL_S = 120;
// Host-only (no Domain) so it never reaches a `*.civitai.com` spoke, and path-scoped so the browser sends it
// to the ONE endpoint entitled to consume it. Lax because the hop that carries it is the spoke's top-level
// GET redirect back to /authorize — cross-site.
const COOKIE_OPTS = {
  path: '/api/auth/oauth/authorize' as const,
  httpOnly: true,
  secure: isSecureCookie(),
  sameSite: 'lax' as const,
};
// The pick cookie is scoped to /authorize, which the consent page can't read; a consent-page pick is also set
// at this path for peekChooserAuthz.
const CONSENT_PAGE_PATH = '/login/oauth/authorize';

const key = (id: string) => `${REDIS_SYS_KEYS.SESSION.PENDING_AUTHZ}:${id}` as const;

export interface PendingAuthz {
  userId: number;
  /**
   * The REGISTRABLE DOMAIN (eTLD+1) of the spoke this identity was minted for — `civitai.red`, not
   * `https://www.civitai.red`.
   *
   * Deliberately coarser than the origin. The two sides are derived on different requests by different code:
   * the record's from the login-start returnUrl, the authorization's from the spoke's `resolveSelfOrigin` on a
   * later hop. Those disagree on host variations this codebase has already had to compensate for
   * (`first-party-bridge.ts` Domain-scopes its bridge cookie precisely because www↔apex was observed in
   * prod), and `SERVER_DOMAIN_*_ALIASES` means a colour genuinely serves several hosts. An exact-origin match
   * would refuse those legitimate logins — and a refusal silently falls back to writing the hub session,
   * i.e. straight back to the bug this exists to fix.
   *
   * Coarsening is safe because this is NOT the control on where a code may be sent. That is
   * `redirectUriMatches` against the registry-synthesized exact callback (authorize/+server.ts), which
   * already fails closed for any unregistered host. This binding exists only to stop a record minted while
   * signing in for one spoke FAMILY being spent on another — red vs green vs preview — which is exactly the
   * boundary the whole change is about.
   */
  domain: string;
}

/**
 * Record `userId` as the identity for an in-flight authorization to a spoke on `domain` (a registrable
 * domain), and set the cookie that carries it. Returns false when nothing was stored — the caller MUST then
 * fall back to writing the hub session cookie, because an authorization with no identity anywhere is a login
 * that dead-ends at /login.
 */
export async function issuePendingAuthz(
  cookies: Cookies,
  userId: number,
  domain: string
): Promise<boolean> {
  const sys = getSysRedis();
  if (!sys) {
    clearPendingAuthz(cookies);
    crossDomainHandoffTotal.inc({ outcome: 'fell_back' });
    return false;
  }
  const id = randomUUID();
  try {
    await sys.set(key(id), JSON.stringify({ userId, domain } satisfies PendingAuthz), {
      EX: TTL_S,
    });
  } catch {
    // redis blip — the caller degrades to the hub session cookie rather than failing the login. A cookie
    // left by an earlier attempt goes too: its record names whoever signed in THEN, and once the store is
    // back /authorize would prefer it over the session this login is about to write.
    clearPendingAuthz(cookies);
    crossDomainHandoffTotal.inc({ outcome: 'fell_back' });
    return false;
  }
  cookies.set(COOKIE, id, { ...COOKIE_OPTS, maxAge: TTL_S });
  crossDomainHandoffTotal.inc({ outcome: 'issued' });
  return true;
}

/**
 * A pick on the hub's account chooser: the account `userId` was chosen for client `clientId` by the hub session
 * `issuer` (whose principal is `principal`). Carries the session's family and sign-in time so the app session
 * minted from it joins that family and keeps its 90-day limit.
 */
export interface ChooserAuthz {
  userId: number;
  clientId: string;
  principal: number;
  issuer: Pick<SessionClaims, 'jti' | 'sub' | 'sid' | 'signedAt' | 'impersonatedBy'>;
  family: string;
  iat0?: number;
}

/**
 * Record an account pick for client `clientId` and set the cookie that carries it to /authorize. Returns false
 * when nothing was stored; the caller must then refuse the pick, never fall back to the session's own account.
 */
export async function issueChooserAuthz(
  cookies: Cookies,
  pick: { userId: number; clientId: string; principal: number; session: SessionClaims },
  { consentPage = false }: { consentPage?: boolean } = {}
): Promise<boolean> {
  const { session } = pick;
  const family = familyId(session);
  const sys = getSysRedis();
  if (!sys || !session.jti || !family) {
    accountChooserTotal.inc({ outcome: 'write_failed' });
    return false;
  }
  const record: ChooserAuthz = {
    userId: pick.userId,
    clientId: pick.clientId,
    principal: pick.principal,
    issuer: {
      jti: session.jti,
      sub: session.sub,
      sid: session.sid,
      signedAt: session.signedAt,
      impersonatedBy: session.impersonatedBy,
    },
    family,
    iat0: session.iat0,
  };
  const id = randomUUID();
  try {
    await sys.set(key(id), JSON.stringify(record), { EX: TTL_S });
  } catch {
    accountChooserTotal.inc({ outcome: 'write_failed' });
    return false;
  }
  cookies.set(PICK_COOKIE, id, { ...COOKIE_OPTS, maxAge: TTL_S });
  if (consentPage)
    cookies.set(PICK_COOKIE, id, { ...COOKIE_OPTS, path: CONSENT_PAGE_PATH, maxAge: TTL_S });
  accountChooserTotal.inc({ outcome: 'issued' });
  return true;
}

/**
 * The account picked for client `clientId` on the consent page, without spending the pick: its userId while
 * the pick is unspent and was made by the hub session presenting it, else null. Read on the consent page only.
 */
export async function peekChooserAuthz(
  cookies: Cookies,
  chooser: ChooserContext
): Promise<number | null> {
  const id = cookies.get(PICK_COOKIE);
  const sys = getSysRedis();
  if (!id || !sys || !chooser.clientId) return null;
  let record: Partial<ChooserAuthz> & { spent?: true };
  try {
    record = JSON.parse((await sys.get<string>(key(id))) ?? 'null') ?? {};
  } catch {
    return null;
  }
  if (record.spent || record.clientId !== chooser.clientId || !Number.isFinite(record.userId))
    return null;
  return (await pickerStillSignedIn(record as ChooserAuthz, chooser)) ? record.userId! : null;
}

/** Stop sending an account pick, on both paths it may be set on. */
export function clearChooserAuthz(cookies: Cookies): void {
  cookies.delete(PICK_COOKIE, { path: CONSENT_PAGE_PATH, secure: COOKIE_OPTS.secure });
  cookies.delete(PICK_COOKIE, { path: COOKIE_OPTS.path, secure: COOKIE_OPTS.secure });
}

/**
 * What a request's pending cookie amounts to:
 *   none     — no record for this flow (no cookie, expired, unparseable, or minted for another spoke): use
 *              the session. An unparseable record names no domain, so it cannot be told apart from another
 *              spoke's; it is deleted along with the cookie.
 *   matched  — the identity the user just signed in as, now spent
 *   refused  — the request carries a cookie for this flow but yields no identity: the store is unreadable,
 *              the record was already spent (by a concurrent request or a repeat of this one), or its userId
 *              is unreadable. The session is NOT an acceptable stand-in: it may hold the account the user is
 *              switching away from.
 */
export type PendingAuthzResult =
  | { status: 'none' }
  | { status: 'matched'; userId: number; lineage?: ChooserLineage }
  | { status: 'refused' };

/** The hub session family and sign-in time an account pick carries to the app session minted from it. */
export type ChooserLineage = { family: string; iat0?: number };

/** The authorization an account pick may be spent on, and the hub session presenting it. */
export type ChooserContext = {
  clientId: string | undefined;
  session: SessionClaims | undefined;
  /** The impersonating moderator, else the session's account. */
  principal: number | undefined;
};

// What a claimed record becomes for the rest of its TTL. It keeps the hand-off's domain (a pick's clientId) so a
// repeat of the same flow is recognised as spent (refused) while another flow still sees "not ours" (none). It
// has no userId, so it can never be read back as an identity.
type SpentMarker = { spent: true; domain: string } | { spent: true; clientId: string };

// Compare-and-swap: replace the record with the spent marker only if it still holds the value this request
// read, so of two requests presenting the same cookie exactly one spends it. KEEPTTL leaves the record's
// remaining lifetime in place.
const CLAIM_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
    return 1
  end
  return 0
`;

/**
 * Consume the pending identity for THIS authorization, if the request carries one. Yields the userId only
 * when the redirect_uri being authorized is on the domain the record was minted for.
 *
 * Single-use ON MATCH: the record is atomically swapped for a spent marker and the cookie cleared before the
 * caller acts on it. A repeat of the same flow that still carries the cookie (a re-run of /authorize, a back
 * button, a concurrent request) finds the marker and is refused, never handed the session's account.
 *
 * On a MISMATCH the record (or marker) and cookie are left ALONE — deliberately. The cookie is path-scoped to
 * this endpoint, but this endpoint also serves every third-party authorization, so a concurrent authorize in
 * another tab would otherwise burn a record it has no claim to and strand the login it belonged to. A
 * mismatch yields no identity, so leaving it grants nothing: an id is only useful on the domain it was minted
 * for, and reaching this code at all already requires the browser that holds the HttpOnly cookie.
 *
 * When the store cannot be read the cookie is kept, so an attempt after the store recovers can still spend
 * it. Every other refusal clears it.
 *
 * What a refusal costs the user is decided by /authorize (see resolveAuthorizingUser), not here.
 */
export async function consumePendingAuthz(
  cookies: Cookies,
  redirectUri: string | undefined,
  chooser?: ChooserContext
): Promise<PendingAuthzResult> {
  // A pick for this client answers first; one for another client leaves the sign-in hand-off to decide.
  if (chooser?.clientId) {
    const picked = await consumeRecord(cookies, true, redirectUri, chooser);
    if (picked.status !== 'none') return picked;
  }
  return consumeRecord(cookies, false, redirectUri, chooser);
}

async function consumeRecord(
  cookies: Cookies,
  pick: boolean,
  redirectUri: string | undefined,
  chooser: ChooserContext | undefined
): Promise<PendingAuthzResult> {
  const id = cookies.get(pick ? PICK_COOKIE : COOKIE);
  if (!id) return { status: 'none' };
  const clear = () => (pick ? clearChooserAuthz(cookies) : clearPendingAuthz(cookies));
  const count = (outcome: string) =>
    (pick ? accountChooserTotal : crossDomainHandoffConsumeTotal).inc({ outcome });

  const sys = getSysRedis();
  if (!sys) {
    count('store_error');
    return { status: 'refused' };
  }
  let raw: string | null;
  try {
    raw = await sys.get<string>(key(id));
  } catch {
    count('store_error');
    return { status: 'refused' };
  }
  if (!raw) {
    clear(); // expired or deleted (a spent record reads as its marker, below) — stop sending it
    count('absent');
    return { status: 'none' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object') {
    clear();
    await sys.del(key(id)).catch(() => undefined);
    count('absent');
    return { status: 'none' };
  }
  const record = parsed as PendingAuthz | ChooserAuthz | SpentMarker;
  // An account pick is bound to the client it was made for; a sign-in hand-off to the spoke's domain.
  if (pick !== ('clientId' in record && typeof record.clientId === 'string')) {
    count('absent');
    return { status: 'none' };
  }

  if ('clientId' in record) {
    if (!chooser?.clientId || chooser.clientId !== record.clientId) {
      count('client_mismatch');
      return { status: 'none' };
    }
  } else {
    const target = redirectUri ? registrableDomainOfUrl(redirectUri) : undefined;
    if (!target || !('domain' in record) || target !== record.domain) {
      // Not ours — leave the record and cookie for the flow they belong to.
      count('domain_mismatch');
      return { status: 'none' };
    }
  }

  if ('spent' in record) {
    clear();
    count('spent');
    return { status: 'refused' };
  }

  const marker = JSON.stringify(
    ('clientId' in record
      ? { spent: true, clientId: record.clientId }
      : { spent: true, domain: record.domain }) satisfies SpentMarker
  );
  let claimed: boolean;
  try {
    claimed = Number(await evalSys(CLAIM_SCRIPT, [key(id)], [raw, marker])) === 1;
  } catch {
    count('store_error');
    return { status: 'refused' };
  }
  clear();
  if (!claimed) {
    // Spent by a concurrent request between our read and our claim.
    count('spent');
    return { status: 'refused' };
  }
  // A record whose userId didn't survive the round trip is a corrupt record, not a hand-off — counting it as
  // `matched` would inflate the very number the operator reads against `issued` to tell if this is working.
  if (!Number.isFinite(record.userId)) {
    count('absent');
    return { status: 'refused' };
  }
  if ('clientId' in record) {
    if (!(await pickerStillSignedIn(record, chooser!))) {
      count('issuer_refused');
      return { status: 'refused' };
    }
    count('matched');
    return {
      status: 'matched',
      userId: record.userId,
      lineage: { family: record.family, iat0: record.iat0 },
    };
  }
  count('matched');
  return { status: 'matched', userId: record.userId };
}

/**
 * The hub session that made the pick is still signed in, and is the one presenting it: same principal, same
 * family, confirmed against the session store, and not ended since.
 */
async function pickerStillSignedIn(
  record: ChooserAuthz,
  chooser: ChooserContext
): Promise<boolean> {
  const { session, principal } = chooser;
  if (!session || isUnconfirmedSession(session)) return false;
  if (principal !== record.principal || familyId(session) !== record.family) return false;
  // Picks are not used during view-as: no unmarked app session is minted from a view-as session.
  if (session.impersonatedBy != null) return false;
  try {
    return !(await sessions.isRevoked(record.issuer));
  } catch {
    return false;
  }
}

/**
 * WHO this authorization is for: the pending record if one was minted for this spoke, otherwise the hub
 * session.
 *
 *   user       — issue the code for this account
 *   signed_out — no hand-off and no session: an ordinary sign-in
 *   refused    — a hand-off for this spoke that yields no account
 *
 * 🔴 Preferring the record over the session is the whole point. The record only exists because the hub cookie
 * was deliberately left pointing at the PREVIOUS user, so on the one flow where both are present — "add
 * account" on civitai.red while signed in on civitai.com as someone else — using the cookie issues the code
 * for the account the user just switched AWAY from.
 *
 * 🔴 And it FAILS CLOSED. Once the request carries a record that was minted for this spoke, or one that cannot
 * be read, `sessionUser` is no longer an acceptable answer: it is by construction the account being switched
 * away from. If the record's user cannot be resolved (a store or db blip, a deleted row) the result is
 * `refused`, and the caller must show the sign-in form, NOT bounce through a /login that redirects a signed-in
 * browser straight back. That bounce either loops (the store is still down and the kept cookie is refused
 * again) or, once the cookie is gone, returns as the session's account: the same wrong-account outcome by
 * one more hop. Signing in on that form writes the hub session for the account the user picks (the
 * returnUrl is hub-relative, so no hand-off), which is the pre-fix behaviour for this one flow.
 */
export async function resolveAuthorizingUser<User>(opts: {
  cookies: Cookies;
  redirectUri: string | undefined;
  sessionUser: User | undefined;
  resolveUser: (userId: number) => Promise<User | null>;
  chooser?: ChooserContext;
}): Promise<AuthorizingUser<User>> {
  const { cookies, redirectUri, sessionUser, resolveUser, chooser } = opts;
  const pending = await consumePendingAuthz(cookies, redirectUri, chooser);
  if (pending.status === 'none') {
    // no record for this flow — ordinary session request
    return sessionUser ? { status: 'user', user: sessionUser } : { status: 'signed_out' };
  }
  if (pending.status === 'refused') return { status: 'refused' };
  const user = await resolveUser(pending.userId).catch(() => null);
  if (!user) return { status: 'refused' };
  return pending.lineage
    ? { status: 'user', user, lineage: pending.lineage }
    : { status: 'user', user };
}

export type AuthorizingUser<User> =
  | { status: 'user'; user: User; lineage?: ChooserLineage }
  | { status: 'signed_out' }
  | { status: 'refused' };

function clearPendingAuthz(cookies: Cookies): void {
  cookies.delete(COOKIE, { path: COOKIE_OPTS.path, secure: COOKIE_OPTS.secure });
}
