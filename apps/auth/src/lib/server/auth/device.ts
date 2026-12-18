import { randomUUID } from 'crypto';
import type { Cookies } from '@sveltejs/kit';
import {
  DEVICE_COOKIE_BASE,
  deviceCookieName,
  deviceCookieNameForSlot,
  hostDeviceCookieName,
  isSecureCookie,
  readDeviceId,
  sessionCookieMode,
  type CookieSlot,
} from '@civitai/auth';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import { evalSys, getSysRedis } from '../redis';
import { clearOtherCookieNames, cookieDomain } from './cookie';
import { cookieJar } from './cookie-jar';
import { DEVICE_FAMILIES_TTL_S, deviceFamiliesKey } from './lineage';

// DEVICE-LEVEL account linking (docs/main-app-auth-cutover.md, section E). A browser is identified by an
// httpOnly `device` cookie; the hub keeps a per-device set of accounts that have authenticated on it, each
// with a `lastSwitchedAt`. Account-switch is authorized against THIS set (+ an active session) — never a
// client-held credential and never a User-to-User DB link, so there's no cross-device association and XSS
// can't read the device id. Accounts idle for >30d are pruned → a switch into them requires a fresh login.
//
// LAZY MATERIALIZATION (capacity): the set is ONLY written once a browser actually has ≥2 distinct linked
// accounts — the only case where the switcher is useful. A plain single-account login writes NOTHING (it would
// otherwise leave a per-browser hash for the ~84% of users who never switch, which had grown the
// `device:accounts:*` keyspace into the bulk of sysRedis). The "2nd account" signal is a session mint for
// userId X on a request whose existing valid session (the incoming civ-token cookie) belongs to a DIFFERENT
// userId Y → linkAccount materializes BOTH X and Y at that moment. touchAccount only REFRESHES an existing set.

const DEVICE_COOKIE = deviceCookieName(); // `__Secure-civ-device` in prod, `civ-device` in dev (env-derived)
// 30-day ROLLING TTL — matches AUTH_SESSION_MAX_AGE (the session lifetime). Refreshed on every
// login/switch/refresh while ≥2 accounts are linked; a browser idle 30 days forgets its account set and a
// switch-into requires a fresh login. The keyspace is bounded by LAZY MATERIALIZATION above (only ~0.01% of
// browsers are ever multi-account → ~1k keys steady-state), NOT by this TTL — so it's purely the shared-device
// "seamless switch-back" / re-auth window (a security/UX knob), not a capacity lever.
const DEVICE_TTL_S = 30 * 24 * 60 * 60;
const ACCOUNT_IDLE_MS = DEVICE_TTL_S * 1000; // per-account: "hasn't switched to this account in 30 days → re-login"
const key = (deviceId: string) => `${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${deviceId}` as const;
const activeKey = (deviceId: string) => `${REDIS_SYS_KEYS.DEVICE.ACTIVE}:${deviceId}` as const;

const cookieOpts = {
  path: '/' as const,
  domain: cookieDomain(),
  httpOnly: true,
  secure: isSecureCookie(),
  sameSite: 'lax' as const,
};

/**
 * Write the device cookie (30-day rolling) into `slot`; the host-only slot carries no Domain. A shared-slot write
 * also replaces a different host-only device id, so host mode can't bring back an id the hub moved off. In host
 * mode, a host-only write expires a different shared-slot device id, so shared mode can't bring one back either.
 */
export function setDeviceCookie(
  cookies: Cookies,
  deviceId: string,
  slot: CookieSlot = sessionCookieMode(null)
): void {
  const name = deviceCookieNameForSlot(slot);
  const shared = deviceCookieNameForSlot('shared');
  const staleShared =
    slot === 'host' &&
    sessionCookieMode(null) === 'host' &&
    shared !== name &&
    cookies.get(shared) !== undefined &&
    cookies.get(shared) !== deviceId;
  cookies.set(name, deviceId, {
    ...cookieOpts,
    domain: slot === 'host' ? undefined : cookieOpts.domain,
    maxAge: DEVICE_TTL_S,
  });
  const host = hostDeviceCookieName();
  if (slot === 'shared' && host !== name) {
    const held = cookies.get(host);
    if (held !== undefined && held !== deviceId) setDeviceCookie(cookies, deviceId, 'host');
  }
  if (staleShared) {
    const domain = cookieDomain();
    cookies.delete(shared, { path: '/', secure: true });
    if (domain) cookies.delete(shared, { path: '/', secure: true, domain });
  }
}

/** Read the device id (or mint one) and ALWAYS (re)set the cookie so its 30-day TTL rolls. Call on login. */
export function getOrCreateDeviceId(cookies: Cookies): string {
  const id = getDeviceId(cookies) ?? randomUUID();
  setDeviceCookie(cookies, id);
  return id;
}

/** Give this browser a new device id, leaving whatever list the old one had behind. */
export function rotateDeviceId(cookies: Cookies): string {
  const id = randomUUID();
  setDeviceCookie(cookies, id);
  return id;
}

/** Read the device id without creating one (switch / list paths — no device cookie ⇒ no linked accounts). */
export function getDeviceId(cookies: Pick<Cookies, 'get'>): string | undefined {
  return readDeviceId(cookieJar(cookies), { host: null })?.value;
}

/** Re-set the (existing) device cookie to roll its 30-day TTL — pairs with touchAccount on a direct browser
 *  switch, so the device cookie doesn't expire while its redis set is still being refreshed. */
export function rollDeviceCookie(cookies: Cookies, deviceId: string): void {
  setDeviceCookie(cookies, deviceId);
}

/** Clear the device cookie on logout — like clearSession, the seamless-switch account set must not survive a
 *  sign-out on a shared machine. Clears the Domain-scoped cookie it was set with AND a host-only one of the same
 *  name (SvelteKit 2.x keys cookies by (domain, path, name), so both Set-Cookies emit) — a Domain-scoped delete
 *  can't remove a host-only `civ-device` of the same name, which would otherwise survive logout. */
export function clearDeviceCookie(cookies: Cookies): void {
  const domain = cookieDomain();
  const secure = isSecureCookie();
  cookies.delete(DEVICE_COOKIE, { path: '/', secure, domain });
  if (domain) cookies.delete(DEVICE_COOKIE, { path: '/', secure });
  clearOtherCookieNames(cookies, DEVICE_COOKIE_BASE, DEVICE_COOKIE);
}

// Refreshes an account already in a multi-account list; never adds one.
const TOUCH_SCRIPT = `
  if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 and redis.call('HLEN', KEYS[1]) >= 2 then
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
    redis.call('EXPIRE', KEYS[1], ARGV[3])
    return 1
  end
  return 0
`;

/**
 * Slide an account's `lastSwitchedAt` and the list's TTL, only when the account is already in a list of ≥2.
 * Never adds an account (only `linkAccount` does, with proof). Lists with <2 fields are left to expire: existing
 * single-account keys must drain, and refreshing them would stop that. Best-effort.
 */
export async function touchAccount(deviceId: string, userId: number): Promise<void> {
  try {
    await evalSys(
      TOUCH_SCRIPT,
      [key(deviceId)],
      [String(userId), String(Date.now()), String(DEVICE_TTL_S)]
    );
  } catch {
    // best-effort — a redis blip must not fail login/switch
  }
}

// Account list (KEYS[1]). No list: create one with both accounts when a distinct prior account is signed in (2),
// else write nothing (0). A list: joined (1) when the new account, or the account of the browser's prior hub
// session, is in it and used within ACCOUNT_IDLE_MS; otherwise -1.
// Family record (KEYS[2], when given): joined by a list join, or when it holds the new or the prior family;
// otherwise -1. A hand-off mints no new family, so it needs the prior family in the record. Either -1 writes
// nothing to both. A join slides the record's TTL only while it holds two families or the browser has a list,
// so an existing single-family record drains. An absent record is created, holding the new and the prior family,
// when the account list is created or joined (so a sign-out ends the list's family and forgets the list), or when
// the prior family is a different family from the new one; a browser with a single family gets none.
// ARGV: new user, prior user ('' if none), now (ms), list TTL (s), idle limit (ms), family ('' if none), prior
// family ('' if none), family record TTL (s).
const JOIN_SCRIPT = `
  local listed
  if redis.call('EXISTS', KEYS[1]) == 0 then
    listed = (ARGV[2] ~= '' and ARGV[2] ~= ARGV[1]) and 2 or 0
  else
    local function fresh(user)
      local at = tonumber(redis.call('HGET', KEYS[1], user) or '')
      return at ~= nil and tonumber(ARGV[3]) - at <= tonumber(ARGV[5])
    end
    if not (fresh(ARGV[1]) or (ARGV[2] ~= '' and fresh(ARGV[2]))) then
      return -1
    end
    listed = 1
  end
  local rec = KEYS[2] ~= nil
  local fam = rec and ARGV[6] ~= ''
  local famExists = rec and redis.call('EXISTS', KEYS[2]) == 1
  if famExists and listed ~= 1
    and not (fam and redis.call('SISMEMBER', KEYS[2], ARGV[6]) == 1)
    and not (ARGV[7] ~= '' and redis.call('SISMEMBER', KEYS[2], ARGV[7]) == 1) then
    return -1
  end
  if listed == 2 then
    redis.call('HSET', KEYS[1], ARGV[2], ARGV[3], ARGV[1], ARGV[3])
  elseif listed == 1 then
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
  end
  if listed ~= 0 then redis.call('EXPIRE', KEYS[1], ARGV[4]) end
  if famExists then
    if fam then redis.call('SADD', KEYS[2], ARGV[6]) end
    if redis.call('SCARD', KEYS[2]) >= 2 or redis.call('EXISTS', KEYS[1]) == 1 then
      redis.call('EXPIRE', KEYS[2], ARGV[8])
    end
  elseif rec and (listed ~= 0 or (fam and ARGV[7] ~= '' and ARGV[7] ~= ARGV[6])) then
    if ARGV[7] ~= '' then redis.call('SADD', KEYS[2], ARGV[7]) end
    if fam then redis.call('SADD', KEYS[2], ARGV[6]) end
    if redis.call('EXISTS', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], ARGV[8]) end
  end
  return listed
`;

/**
 * Add a signed-in account to this browser's account list (the switcher) and, with `families`, its session family
 * to the browser's family record. `priorUserId` and `families.proofFamily` come from the verified hub session the
 * browser held before this sign-in, never from the request. `families.family` is absent when the sign-in minted
 * no session (a hand-off): a new list's record is then seeded with the proof family alone.
 *
 * `'created'`: a new list holds both accounts. `'joined'`: the account joined an existing list. `'none'`: there
 * is no list (a single-account browser). `'rotate'`: the browser has a list or family record this sign-in can't
 * show it belongs to, and nothing was written; the caller moves the browser to a new device id.
 */
export async function linkAccount(
  deviceId: string,
  newUserId: number,
  priorUserId?: number | null,
  families?: { family?: string; proofFamily?: string }
): Promise<'created' | 'joined' | 'none' | 'rotate'> {
  const result = Number(
    await evalSys(
      JOIN_SCRIPT,
      families ? [key(deviceId), deviceFamiliesKey(deviceId)] : [key(deviceId)],
      [
        String(newUserId),
        priorUserId != null ? String(priorUserId) : '',
        String(Date.now()),
        String(DEVICE_TTL_S),
        String(ACCOUNT_IDLE_MS),
        families?.family ?? '',
        families?.proofFamily ?? '',
        String(DEVICE_FAMILIES_TTL_S),
      ]
    )
  );
  if (result === -1) return 'rotate';
  if (result === 2) return 'created';
  return result === 1 ? 'joined' : 'none';
}

/** Both the caller's principal and the target are in this browser's account list and used within 30 days. */
export async function canSwitch(
  deviceId: string,
  principal: number,
  target: number
): Promise<boolean> {
  return (
    (await isLinkedAndFresh(deviceId, principal)) && (await isLinkedAndFresh(deviceId, target))
  );
}

/** The device's linked accounts (idle >30d pruned). */
export async function listAccounts(
  deviceId: string
): Promise<{ userId: number; lastSwitchedAt: number }[]> {
  const sys = getSysRedis();
  if (!sys) return [];
  let all: Record<string, string>;
  try {
    all = await sys.hGetAll<string>(key(deviceId));
  } catch {
    return [];
  }
  const now = Date.now();
  const fresh: { userId: number; lastSwitchedAt: number }[] = [];
  const stale: string[] = [];
  for (const [uid, ts] of Object.entries(all)) {
    const lastSwitchedAt = Number(ts);
    if (!Number.isFinite(lastSwitchedAt) || now - lastSwitchedAt > ACCOUNT_IDLE_MS) stale.push(uid);
    else fresh.push({ userId: Number(uid), lastSwitchedAt });
  }
  if (stale.length) await sys.hDel(key(deviceId), stale).catch(() => {});
  return fresh.sort((a, b) => b.lastSwitchedAt - a.lastSwitchedAt);
}

/** True iff the target is linked to this device AND fresh (<30d). The switch authorization check. */
export async function isLinkedAndFresh(deviceId: string, userId: number): Promise<boolean> {
  return (await linkedAt(deviceId, userId)) != null;
}

/** The account's `lastSwitchedAt` on this device when it is linked and fresh (<30d), else null. */
export async function linkedAt(deviceId: string, userId: number): Promise<number | null> {
  const sys = getSysRedis();
  if (!sys) return null;
  try {
    const ts = await sys.hGet<string>(key(deviceId), String(userId));
    if (!ts) return null;
    const at = Number(ts);
    return Date.now() - at <= ACCOUNT_IDLE_MS ? at : null;
  } catch {
    return null;
  }
}

/**
 * True when the user's sessions were all ended ("sign out everywhere", a ban) after `since` (ms). A browser's
 * list keeps the account until it is removed or idles out, so a sign-out on another device leaves it listed;
 * comparing the per-user cutoff with the account's `lastSwitchedAt` tells whether this browser has signed in as
 * it since. A read that fails, or no store, counts as ended.
 */
export async function wasSignedOutSince(userId: number, since: number): Promise<boolean> {
  const sys = getSysRedis();
  if (!sys) return true;
  try {
    const cut = await sys.get<string>(`${REDIS_SYS_KEYS.SESSION.USER_CUT}:${userId}` as const);
    return cut != null && Number(cut) > since;
  } catch {
    return true;
  }
}

const HLEN_SCRIPT = `return redis.call('HLEN', KEYS[1])`;

/**
 * Record `principal` as the account the hub signed this browser in as, for its signed-in apps to follow. Only
 * where the hub's own cookie reaches the browser, and only while the browser has an account list (a browser
 * without one has no other account to follow). Best-effort.
 */
export async function writeActivePointer(deviceId: string, principal: number): Promise<void> {
  try {
    // Two single-key calls, not one script: on a cluster the two keys can sit in different slots. A list
    // that changes between them only makes the pointer stale, and the hub's account check still decides
    // who an app signs in as.
    if (Number(await evalSys(HLEN_SCRIPT, [key(deviceId)], [])) < 2) return;
    await getSysRedis()?.set(activeKey(deviceId), `${principal}:${Date.now()}`, {
      EX: DEVICE_TTL_S,
    });
  } catch {
    // best-effort, like touchAccount
  }
}

const UNPOINT_SCRIPT = `redis.call('DEL', KEYS[1]) return 1`;

export async function deleteActivePointer(deviceId: string): Promise<void> {
  try {
    await evalSys(UNPOINT_SCRIPT, [activeKey(deviceId)], []);
  } catch {
    // best-effort, like touchAccount
  }
}

/** Remove an account from this device's set (explicit "remove from this browser"). */
export async function removeAccount(deviceId: string, userId: number): Promise<void> {
  const sys = getSysRedis();
  if (!sys) return;
  await sys.hDel(key(deviceId), String(userId)).catch(() => {});
}
