import { createHash, randomBytes } from 'crypto';
import { decodeJwt } from 'jose';
import { familyId, safeReturnPath, type SessionClaims } from '@civitai/auth';
import { REDIS_KEYS } from '@civitai/redis';
import { getRedis } from '../redis';
import type { EvalCapableClient } from '../oauth/redis-atomic';
import { logToAxiom } from '../axiom';
import { cookieDomain } from './cookie';
import { registrableDomain } from './domain';

// After civitai.com switches account server-to-server, the browser makes one visit to /switch/follow with a
// one-time ticket, and the hub moves its own session to the same account. The ticket names the account, the
// session civitai.com was just given, and the browser it was given to.

const TTL_S = 60;

// The cache Redis: a ticket lives a minute, and an evicted one only means the hub does not follow.
const store = () => getRedis() as unknown as EvalCapableClient | null;

export interface FollowTicket {
  deviceId: string;
  userId: number;
  jti: string;
  sid?: string;
  iat0?: number;
  familyId: string;
  issuedAt: number;
}

const ticketKey = (ticket: string) =>
  `${REDIS_KEYS.SESSION.SWITCH_FOLLOW}:${createHash('sha256').update(ticket).digest('base64url')}`;

/** The site the hub's cookies are scoped to (`civitai.com` in prod), or undefined when they are host-only. */
function hubCookieSite(): string | undefined {
  const domain = cookieDomain();
  return domain ? registrableDomain(domain.replace(/^\./, '')) : undefined;
}

/** Whether `host` (a Host header, port allowed) is the hub's cookie site or one of its subdomains. */
export function onHubCookieSite(host: unknown): boolean {
  const site = hubCookieSite();
  if (!site || typeof host !== 'string') return false;
  return registrableDomain(host.split(':')[0]) === site;
}

/** Where /switch/follow sends the browser: a path on the cookie site's own origin, else its home page. */
export function followReturnUrl(returnUrl: string | null): string {
  const site = hubCookieSite();
  if (!site) return '/';
  const origin = `https://${site}`;
  try {
    const url = new URL(returnUrl ?? '');
    if (url.origin === origin) {
      const path = safeReturnPath(url.pathname + url.search + url.hash);
      if (path) return origin + path;
    }
  } catch {
    // fall through to the home page
  }
  return `${origin}/`;
}

/**
 * Store a ticket for the session `token` that civitai.com was just given on `deviceId`. Undefined when it can't
 * be stored: the switch still stands, and the hub just doesn't follow.
 */
export async function issueFollowTicket(
  token: string,
  deviceId: string
): Promise<string | undefined> {
  try {
    const claims = decodeJwt(token) as SessionClaims;
    const family = familyId(claims);
    if (!claims.jti || !family) return undefined;
    const record: FollowTicket = {
      deviceId,
      userId: Number(claims.sub),
      jti: claims.jti,
      ...(claims.sid ? { sid: claims.sid } : {}),
      ...(claims.iat0 != null ? { iat0: claims.iat0 } : {}),
      familyId: family,
      issuedAt: claims.signedAt ?? Date.now(),
    };
    const redis = store();
    if (!redis) return undefined;
    const ticket = randomBytes(32).toString('base64url');
    await redis.eval(`redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]) return 1`, {
      keys: [ticketKey(ticket)],
      arguments: [JSON.stringify(record), String(TTL_S)],
    });
    return ticket;
  } catch (err) {
    void logToAxiom({ type: 'error', name: 'switch-follow-issue-failed', message: String(err) });
    return undefined;
  }
}

const CONSUME_SCRIPT = `
  local v = redis.call('GET', KEYS[1])
  if v then redis.call('DEL', KEYS[1]) end
  return v
`;

/** Read and delete a ticket in one step. Null when it is absent or spent; throws when the store can't say. */
export async function consumeFollowTicket(ticket: string): Promise<FollowTicket | null> {
  const redis = store();
  if (!redis) throw new Error('no ticket store');
  const raw = await redis.eval(CONSUME_SCRIPT, { keys: [ticketKey(ticket)], arguments: [] });
  if (typeof raw !== 'string') return null;
  return JSON.parse(raw) as FollowTicket;
}
