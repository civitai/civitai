/**
 * The viewer's last Buzz balance, kept in localStorage so a new page load or tab can show it without
 * a `buzz.getBuzzAccount` call (flag `buzzBalanceReuse`).
 *
 * - localStorage, not sessionStorage: sessionStorage is per tab, so a new tab would never find a
 *   copy, and reuse across tabs is the point.
 * - One entry, stamped with the user id. A read for any other user finds nothing and drops the
 *   entry, and a write replaces it, so one account's balance is never shown to another on a shared
 *   browser. Sign-out clears it (`handleSignOut`).
 * - The stored time is when the server last answered with the WHOLE balance, never when it was
 *   copied or when a signal changed one account type: a tab that reused a copy writes it back with
 *   its original time, and a signal rewrites the values under the same time, so neither a chain of
 *   tabs nor a stream of signals keeps a copy alive past 2 minutes of server silence.
 */

export const BUZZ_BALANCE_STORAGE_KEY = 'buzz-balance-reuse';
export const BUZZ_BALANCE_REUSE_MAX_AGE_MS = 120_000;

/**
 * Where payment providers send the viewer back (Stripe, Paddle, Coinbase, NowPayments, emerchantpay
 * success and cancel URLs, the billing portal's return). A credit can land while no tab listens to
 * signals, so a load here always asks the server.
 */
const PAYMENT_RETURN_PATHS = ['/payment', '/purchase', '/user/membership'];

export function isPaymentReturnPath(pathname: string) {
  return PAYMENT_RETURN_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

export type StoredBuzzBalance = { balance: Record<string, number>; at: number };
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** `window.localStorage`, or nothing where it is absent or throws (SSR, blocked storage). */
export function getBuzzBalanceStorage(): StorageLike | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function parse(raw: string | null) {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as { userId?: unknown; at?: unknown; balance?: unknown };
    if (typeof value.userId !== 'number' || typeof value.at !== 'number') return undefined;
    const balance = value.balance;
    if (!balance || typeof balance !== 'object') return undefined;
    const entries = Object.entries(balance as Record<string, unknown>);
    if (!entries.every(([, v]) => typeof v === 'number' && Number.isFinite(v))) return undefined;
    return { userId: value.userId, at: value.at, balance: balance as Record<string, number> };
  } catch {
    return undefined;
  }
}

/**
 * The stored balance for `userId` if it is at most `BUZZ_BALANCE_REUSE_MAX_AGE_MS` old at `now`.
 * An entry for another user (or an unreadable one) is removed.
 */
export function readReusableBuzzBalance(
  storage: StorageLike | undefined,
  userId: number,
  now: number
): StoredBuzzBalance | undefined {
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(BUZZ_BALANCE_STORAGE_KEY);
    const stored = parse(raw);
    if (!stored || stored.userId !== userId) {
      if (raw !== null) storage.removeItem(BUZZ_BALANCE_STORAGE_KEY);
      return undefined;
    }
    const age = now - stored.at;
    if (age < 0 || age > BUZZ_BALANCE_REUSE_MAX_AGE_MS) return undefined;
    return { balance: stored.balance, at: stored.at };
  } catch {
    return undefined;
  }
}

function sameBalance(a: Record<string, number>, b: Record<string, number>) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * Stores `balance` for `userId`, stamped `at` (when the server last confirmed the whole balance),
 * unless the stored copy for that user was confirmed later. An equal stamp is a signal's update to a
 * copy confirmed at the same time, so the values are replaced and the stamp is kept.
 */
export function writeBuzzBalance(
  storage: StorageLike | undefined,
  userId: number,
  balance: Record<string, number>,
  at: number
) {
  if (!storage) return;
  try {
    const stored = parse(storage.getItem(BUZZ_BALANCE_STORAGE_KEY));
    if (stored && stored.userId === userId) {
      if (stored.at > at) return;
      // Every mounted reader writes the same answer; only the first one changes anything.
      if (stored.at === at && sameBalance(stored.balance, balance)) return;
    }
    storage.setItem(BUZZ_BALANCE_STORAGE_KEY, JSON.stringify({ userId, at, balance }));
  } catch {
    // Full or blocked storage: the next load fetches, as with the flag off.
  }
}

export function clearBuzzBalance(storage: StorageLike | undefined = getBuzzBalanceStorage()) {
  try {
    storage?.removeItem(BUZZ_BALANCE_STORAGE_KEY);
  } catch {}
}
