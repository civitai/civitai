import type { Cookies } from '@sveltejs/kit';
import type { SessionClaims, SessionUser } from '@civitai/auth';
import {
  canSwitch,
  isLinkedAndFresh,
  linkedAt,
  listAccounts,
  rollDeviceCookie,
  touchAccount,
  wasSignedOutSince,
  writeActivePointer,
} from './device';
import { mintUserSession, setSessionCookie } from './session';
import { clearPendingAuthz } from './pending-authz';
import { getOrProduceSessionUser } from './session-producer';
import { assertSessionUserFor, orUnavailable } from './session-user-check';
import { sessions } from './registry';
import { trackImpersonation } from './mod-activity';
import { logToAxiom } from '../axiom';

// The browser's account switcher, shared by every hub surface that lists or switches accounts
// (/api/auth/accounts, /api/auth/switch, the consent page's picker). One membership rule for all of them: the
// caller's principal (the impersonating moderator, else the active account) and the target are both in this
// browser's account list and used within 30 days, and the target has not been signed out everywhere since this
// browser last used it. See docs/main-app-auth-cutover.md (E).

type SwitchLocals = Pick<App.Locals, 'user' | 'session' | 'impersonatedBy'>;

export type ChooserAccount = {
  userId: number;
  username?: string;
  image?: string;
  /** Absent for the active account when it is shown without being in the list. */
  lastSwitchedAt?: number;
  active: boolean;
};

export type SwitchResult =
  | { ok: true; token: string; userId: number }
  | { ok: false; status: 403 | 404; reason: 'not-linked' | 'no-user' | 'inactive' }
  | { ok: false; status: 503; reason: 'view-as-not-ended' };

/**
 * Switch the hub session to a linked account: checks membership, refuses banned or deleted accounts, mints a
 * session in the caller's family (impersonation cleared), sets the hub cookie and slides the account's idle clock.
 * Switching out of view-as ends it, as exit does.
 * The caller must already have an active session (`locals.user`). `writePointer`: see `completeSwitch`.
 */
export async function switchToLinkedAccount(
  { cookies, locals }: { cookies: Cookies; locals: SwitchLocals },
  deviceId: string,
  targetUserId: number,
  writePointer: boolean
): Promise<SwitchResult> {
  const target = await resolveSwitchTarget(locals, deviceId, targetUserId);
  if (!target.ok) return target;
  return orUnavailable(
    completeSwitch(
      { cookies, locals },
      target.user,
      targetUserId,
      locals.session,
      deviceId,
      writePointer
    )
  );
}

/**
 * Move the hub session to `user`, an account the caller has already been allowed to switch to: ends a view-as,
 * mints in `parent`'s family with impersonation cleared, sets the hub cookie and, given a device id, slides the
 * account's idle clock and rolls the device cookie. `writePointer` is false when the hub cookie this sets never
 * reaches the browser (a server-to-server call), so the browser's apps aren't sent after an account the hub
 * isn't signed in as. `userId` is the account the caller set out to switch to; a `user` with any other id
 * is refused before anything changes.
 */
export async function completeSwitch(
  { cookies, locals }: { cookies: Cookies; locals: SwitchLocals },
  user: SessionUser,
  userId: number,
  parent: SessionClaims | null | undefined,
  deviceId: string | undefined,
  writePointer: boolean
): Promise<SwitchResult> {
  assertSessionUserFor(user, userId, 'mint');
  // Cut what the view-as session minted first, and fail rather than leave those credentials live.
  const moderatorId = locals.impersonatedBy;
  if (moderatorId != null) {
    try {
      await sessions.invalidateImpersonationsBy(moderatorId);
    } catch (err) {
      void logToAxiom({
        type: 'error',
        name: 'impersonation-switch-cut-failed',
        message: String(err),
        moderatorId,
      });
      return { ok: false, status: 503, reason: 'view-as-not-ended' };
    }
  }

  const token = await mintUserSession(user, userId, { parent, clearImpersonation: true });
  if (moderatorId != null) await trackImpersonation(moderatorId, locals.user!.id, 'off');
  if (deviceId) await touchAccount(deviceId, userId);
  setSessionCookie(cookies, token);
  // As at sign-in: an unspent hand-off must not be spent for its own account after this switch.
  clearPendingAuthz(cookies);
  if (deviceId) rollDeviceCookie(cookies, deviceId);
  if (deviceId && writePointer) await writeActivePointer(deviceId, userId);
  return { ok: true, token, userId };
}

/**
 * The accounts this browser can switch to, newest first, with display fields. Accounts signed out everywhere
 * since this browser last used them are left out, except the principal, whose live session is newer. When the
 * principal is not in the list, the list is empty, or with `includeActive` holds only the active account, which
 * `includeActive` otherwise puts first when the list doesn't have it. Fewer than `minAccounts` rows give an
 * empty list without looking any of them up.
 */
export async function listChooserAccounts(
  locals: SwitchLocals,
  deviceId: string | undefined,
  { includeActive = false, minAccounts = 0 }: { includeActive?: boolean; minAccounts?: number } = {}
): Promise<ChooserAccount[]> {
  const activeUserId = locals.user?.id;
  if (activeUserId == null) return [];
  const principal = locals.impersonatedBy ?? activeUserId;

  const linked =
    deviceId && (await isLinkedAndFresh(deviceId, principal)) ? await listAccounts(deviceId) : [];
  const kept = (
    await Promise.all(
      linked.map(async (account) =>
        account.userId === principal ||
        !(await wasSignedOutSince(account.userId, account.lastSwitchedAt))
          ? account
          : null
      )
    )
  ).filter((account) => account !== null);

  const rows: { userId: number; lastSwitchedAt?: number }[] = kept;
  if (includeActive && !rows.some((a) => a.userId === activeUserId))
    rows.unshift({ userId: activeUserId });
  if (rows.length < minAccounts) return [];

  return Promise.all(
    rows.map(async ({ userId, lastSwitchedAt }) => {
      const account = await getOrProduceSessionUser(userId).catch(() => null);
      return {
        userId,
        username: account?.username,
        image: account?.image,
        ...(lastSwitchedAt != null && { lastSwitchedAt }),
        active: userId === activeUserId,
      };
    })
  );
}

type SwitchTarget =
  | { ok: true; user: NonNullable<Awaited<ReturnType<typeof getOrProduceSessionUser>>> }
  | Extract<SwitchResult, { ok: false }>;

/**
 * Whether the caller may switch, or pick an account for an app, to `targetUserId` on this browser: the same
 * membership rule as the switcher, and the account is not banned or deleted. The caller must already have an
 * active session (`locals.user`).
 */
export async function resolveSwitchTarget(
  locals: SwitchLocals,
  deviceId: string,
  targetUserId: number
): Promise<SwitchTarget> {
  const principal = locals.impersonatedBy ?? locals.user!.id;
  if (!(await isSwitchTarget(deviceId, principal, targetUserId)))
    return { ok: false, status: 403, reason: 'not-linked' };

  const user = await orUnavailable(getOrProduceSessionUser(targetUserId));
  if (!user) return { ok: false, status: 404, reason: 'no-user' };
  if (user.bannedAt || user.deletedAt) return { ok: false, status: 403, reason: 'inactive' };
  return { ok: true, user };
}

async function isSwitchTarget(
  deviceId: string,
  principal: number,
  target: number
): Promise<boolean> {
  if (!(await canSwitch(deviceId, principal, target))) return false;
  const at = await linkedAt(deviceId, target);
  return at != null && !(await wasSignedOutSince(target, at));
}
