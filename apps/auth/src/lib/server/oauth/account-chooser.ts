import type { Cookies } from '@sveltejs/kit';
import { isUserFlagOn } from '../flipt';
import { accountChooserTotal } from '../metrics';
import { resolveSwitchTarget } from '../auth/account-switch';
import { clearChooserAuthz, issueChooserAuthz } from '../auth/pending-authz';
import { consumeRateLimit } from '../auth/rate-limit';
import { isUnconfirmedSession } from '../auth/unconfirmed-session';
import { isSkipConsentRedirectUri } from './redirect-uri';
import { parsePrompt } from './prompt';

// The hub's "Choose an account" page (/choose). An app that has no consent screen (a first-party spoke, or a
// registered app staff marked skipConsent) sends `prompt=select_account` to /authorize, which, with this flag
// on for the signed-in account, sends the browser here to pick the account the app signs in as. The pick is
// handed back to /authorize as a single-use record (pending-authz.ts), so the hub session is left as it is.
// Off, select_account is ignored for those apps and /choose falls back to the add-account sign-in.
export const ACCOUNT_CHOOSER_FLAG = 'hub-account-chooser';

/** Whether a client skips the consent screen for this redirect_uri, before any prompt is considered. */
export function skipsConsentScreen(
  client: { isFirstParty: boolean; skipConsent: boolean; redirectUris: string[] },
  redirectUri: string
): boolean {
  return client.isFirstParty
    ? client.skipConsent
    : client.skipConsent &&
        client.redirectUris.includes(redirectUri) &&
        isSkipConsentRedirectUri(redirectUri);
}

/**
 * Whether /authorize sends this client's prompt=select_account to the hub chooser: it shows no consent screen
 * after the pick. A registered app that also asks for prompt=consent picks on the consent page instead, since a
 * pick spent by /authorize on the way to the consent screen would be lost there.
 */
export function choosesOnHub(
  client: { isFirstParty: boolean; skipConsent: boolean; redirectUris: string[] },
  redirectUri: string,
  prompt: Set<string>
): boolean {
  return skipsConsentScreen(client, redirectUri) && (client.isFirstParty || !prompt.has('consent'));
}

/** The authorize request with `select_account` taken out of its prompt, so going back to /authorize can't loop. */
export function withoutSelectAccount(params: Record<string, string>): Record<string, string> {
  const { prompt, ...rest } = params;
  const remaining = [...parsePrompt(prompt)].filter((p) => p !== 'select_account');
  return remaining.length > 0 ? { ...rest, prompt: remaining.join(' ') } : rest;
}

/** A hub-relative URL for `path` carrying `params` as its query. */
export function hubPath(path: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  return query ? `${path}?${query}` : path;
}

/** Count one account pick (or switch) against the signed-in principal's per-minute allowance. */
export function consumePickRateLimit(principal: number) {
  return consumeRateLimit('account-pick', String(principal), 10, 60);
}

type ChooserLocals = Pick<App.Locals, 'user' | 'session' | 'impersonatedBy'>;

/** Who acts in the chooser: the impersonating moderator, else the signed-in account. */
export function principalOf(locals: ChooserLocals): number {
  return locals.impersonatedBy ?? locals.user!.id;
}

/** Whether the account chooser is on for this signed-in browser (the flag is read for the principal). */
export async function isChooserOn(locals: ChooserLocals): Promise<boolean> {
  return !!locals.user && (await isUserFlagOn(ACCOUNT_CHOOSER_FLAG, principalOf(locals)));
}

export type PickResult =
  | { ok: true }
  | { ok: false; status: number; outcome: string }
  /** Over the pick allowance: the caller answers 429 with this many seconds to wait. */
  | { ok: false; retryAfter: number };

/**
 * Pick `targetUserId` as the account client `clientId` signs in as, for this browser's hub session, without
 * touching that session. The session's own account needs no record (any earlier pick is dropped, so it isn't
 * spent instead); another account is recorded for /authorize. Refused, with nothing recorded, unless the
 * session is confirmed, within its pick allowance, and the target passes the switcher's membership rule and is
 * active, or when the record can't be written. `consentPage` also sends the pick to the consent page.
 */
export async function pickAccountForApp(opts: {
  cookies: Cookies;
  locals: ChooserLocals;
  deviceId: string | undefined;
  targetUserId: number;
  clientId: string;
  consentPage?: boolean;
}): Promise<PickResult> {
  const { cookies, locals, deviceId, targetUserId, clientId, consentPage } = opts;
  const refuse = (status: number, outcome: string): PickResult => {
    accountChooserTotal.inc({ outcome });
    return { ok: false, status, outcome };
  };
  const session = locals.session;
  // A session the hub accepted without reading the session store can't vouch for the pick.
  if (!locals.user || !session || isUnconfirmedSession(session)) return refuse(503, 'unconfirmed');
  const principal = principalOf(locals);
  const limit = await consumePickRateLimit(principal);
  if (!limit.ok) {
    accountChooserTotal.inc({ outcome: 'rate_limited' });
    return { ok: false, retryAfter: limit.retryAfter };
  }

  if (targetUserId === locals.user.id) {
    clearChooserAuthz(cookies);
    accountChooserTotal.inc({ outcome: 'picked_session' });
    return { ok: true };
  }
  if (!deviceId) return refuse(403, 'pick_refused');
  const target = await resolveSwitchTarget(locals, deviceId, targetUserId);
  if (!target.ok) return refuse(target.status, 'pick_refused');
  const pick = { userId: targetUserId, clientId, principal, session };
  if (!(await issueChooserAuthz(cookies, pick, { consentPage })))
    return refuse(503, 'pick_refused');
  return { ok: true };
}
