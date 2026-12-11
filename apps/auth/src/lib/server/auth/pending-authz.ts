import { randomUUID } from 'crypto';
import type { Cookies } from '@sveltejs/kit';
import { cookiePrefix, isSecureCookie } from '@civitai/auth';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import { evalSys, getSysRedis } from '../redis';
import { registrableDomainOfUrl } from './domain';
import { crossDomainHandoffTotal, crossDomainHandoffConsumeTotal } from '../metrics';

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
  | { status: 'matched'; userId: number }
  | { status: 'refused' };

// What a claimed record becomes for the rest of its TTL. It keeps the domain so a repeat of the same flow is
// recognised as spent (refused) while another spoke's authorization still sees "not ours" (none). It has no
// userId, so it can never be read back as an identity.
interface SpentMarker {
  spent: true;
  domain: string;
}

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
  redirectUri: string | undefined
): Promise<PendingAuthzResult> {
  const id = cookies.get(COOKIE);
  if (!id) return { status: 'none' };

  const sys = getSysRedis();
  if (!sys) {
    crossDomainHandoffConsumeTotal.inc({ outcome: 'store_error' });
    return { status: 'refused' };
  }
  let raw: string | null;
  try {
    raw = await sys.get<string>(key(id));
  } catch {
    crossDomainHandoffConsumeTotal.inc({ outcome: 'store_error' });
    return { status: 'refused' };
  }
  if (!raw) {
    clearPendingAuthz(cookies); // expired or deleted (a spent record reads as its marker, below) — stop sending it
    crossDomainHandoffConsumeTotal.inc({ outcome: 'absent' });
    return { status: 'none' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object') {
    clearPendingAuthz(cookies);
    await sys.del(key(id)).catch(() => undefined);
    crossDomainHandoffConsumeTotal.inc({ outcome: 'absent' });
    return { status: 'none' };
  }
  const record = parsed as PendingAuthz | SpentMarker;

  const target = redirectUri ? registrableDomainOfUrl(redirectUri) : undefined;
  if (!target || target !== record.domain) {
    // Not ours — leave the record and cookie for the flow they belong to.
    crossDomainHandoffConsumeTotal.inc({ outcome: 'domain_mismatch' });
    return { status: 'none' };
  }

  if ('spent' in record) {
    clearPendingAuthz(cookies);
    crossDomainHandoffConsumeTotal.inc({ outcome: 'spent' });
    return { status: 'refused' };
  }

  const marker = JSON.stringify({ spent: true, domain: record.domain } satisfies SpentMarker);
  let claimed: boolean;
  try {
    claimed = Number(await evalSys(CLAIM_SCRIPT, [key(id)], [raw, marker])) === 1;
  } catch {
    crossDomainHandoffConsumeTotal.inc({ outcome: 'store_error' });
    return { status: 'refused' };
  }
  clearPendingAuthz(cookies);
  if (!claimed) {
    // Spent by a concurrent request between our read and our claim.
    crossDomainHandoffConsumeTotal.inc({ outcome: 'spent' });
    return { status: 'refused' };
  }
  // A record whose userId didn't survive the round trip is a corrupt record, not a hand-off — counting it as
  // `matched` would inflate the very number the operator reads against `issued` to tell if this is working.
  if (!Number.isFinite(record.userId)) {
    crossDomainHandoffConsumeTotal.inc({ outcome: 'absent' });
    return { status: 'refused' };
  }
  crossDomainHandoffConsumeTotal.inc({ outcome: 'matched' });
  return { status: 'matched', userId: record.userId };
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
}): Promise<AuthorizingUser<User>> {
  const { cookies, redirectUri, sessionUser, resolveUser } = opts;
  const pending = await consumePendingAuthz(cookies, redirectUri);
  if (pending.status === 'none') {
    // no record for this flow — ordinary session request
    return sessionUser ? { status: 'user', user: sessionUser } : { status: 'signed_out' };
  }
  if (pending.status === 'refused') return { status: 'refused' };
  const user = await resolveUser(pending.userId).catch(() => null);
  return user ? { status: 'user', user } : { status: 'refused' };
}

export type AuthorizingUser<User> =
  | { status: 'user'; user: User }
  | { status: 'signed_out' }
  | { status: 'refused' };

function clearPendingAuthz(cookies: Cookies): void {
  cookies.delete(COOKIE, { path: COOKIE_OPTS.path, secure: COOKIE_OPTS.secure });
}
