import { fail, redirect } from '@sveltejs/kit';
import { dev } from '$app/environment';
import type { Actions, PageServerLoad } from './$types';
import { db } from '$lib/server/db/db';
import { accountChooserTotal } from '$lib/server/metrics';
import { getDeviceId } from '$lib/server/auth/device';
import { listChooserAccounts, switchToLinkedAccount } from '$lib/server/auth/account-switch';
import { buildPostLoginRedirect } from '$lib/server/auth/redirect';
import { NO_FRAMING } from '$lib/server/auth/same-origin';
import { isUnconfirmedSession } from '$lib/server/auth/unconfirmed-session';
import {
  choosesOnHub,
  consumePickRateLimit,
  hubPath,
  isChooserOn,
  pickAccountForApp,
  principalOf,
  withoutSelectAccount,
} from '$lib/server/oauth/account-chooser';
import { isAppBlockOauthClientId } from '$lib/server/oauth/block-guard';
import { buildPostLoginOriginCheck } from '$lib/server/oauth/first-party';
import { resolveClientLite } from '$lib/server/oauth/model';
import { parsePrompt } from '$lib/server/oauth/prompt';
import { redirectUriMatches } from '$lib/server/oauth/redirect-uri';

// "Choose an account": the accounts signed in on this browser, to pick one for an app (reached from
// /authorize with prompt=select_account; the request rides along as query params) or, with only `returnUrl`,
// to switch the hub to one (the civitai.com switcher, on the hub). Behind the per-user flag
// `hub-account-chooser`; off, the page is the add-account sign-in.
//
// An app pick is handed to /authorize as a single-use record (pickAccountForApp) and leaves the hub session
// alone. When it can't be recorded the pick is refused: the session's own account is never a stand-in.

type ChooserRequest =
  | { kind: 'switch'; returnUrl: string }
  | { kind: 'app'; params: Record<string, string>; clientId: string; appName: string }
  | { kind: 'invalid' };

/**
 * What the page was opened for. An app request must name a client whose redirect_uri is registered and
 * that won't show the consent screen (those apps pick on the consent page instead).
 */
async function readChooserRequest(
  source: Iterable<[string, FormDataEntryValue]>
): Promise<ChooserRequest> {
  const params: Record<string, string> = {};
  for (const [key, value] of source) if (typeof value === 'string') params[key] = value;
  const { returnUrl, userId: _userId, account: _account, ...authorize } = params;
  if (!authorize.client_id) return { kind: 'switch', returnUrl: returnUrl ?? '' };

  const clientId = authorize.client_id;
  const redirectUri = authorize.redirect_uri;
  if (isAppBlockOauthClientId(clientId) || !redirectUri) return { kind: 'invalid' };
  const client = await resolveClientLite(clientId, redirectUri, 'authorize');
  if (
    !client ||
    !redirectUriMatches(client.redirectUris, redirectUri) ||
    !choosesOnHub(client, redirectUri, parsePrompt(authorize.prompt))
  )
    return { kind: 'invalid' };
  return {
    kind: 'app',
    params: withoutSelectAccount(authorize),
    clientId,
    appName: await appName(client.isFirstParty, clientId, redirectUri),
  };
}

async function appName(
  isFirstParty: boolean,
  clientId: string,
  redirectUri: string
): Promise<string> {
  const host = new URL(redirectUri).host;
  if (isFirstParty) return host;
  const row = await db
    .selectFrom('OauthClient')
    .select(['name'])
    .where('id', '=', clientId)
    .executeTakeFirst();
  return row?.name ?? host;
}

/** The add-account sign-in, used when the chooser is off. */
function switchAccountsLogin(request: ChooserRequest): string {
  const back =
    request.kind === 'app'
      ? hubPath('/api/auth/oauth/authorize', request.params)
      : request.kind === 'switch'
      ? request.returnUrl
      : '';
  return `/login?reason=switch-accounts${back ? `&returnUrl=${encodeURIComponent(back)}` : ''}`;
}

export const load: PageServerLoad = async ({ url, locals, cookies, setHeaders }) => {
  setHeaders(NO_FRAMING);
  const here = url.pathname + url.search;
  if (!locals.user) redirect(303, `/login?returnUrl=${encodeURIComponent(here)}`);

  const chooser = await readChooserRequest(url.searchParams.entries());
  if (!(await isChooserOn(locals))) {
    accountChooserTotal.inc({ outcome: 'flag_off' });
    redirect(303, switchAccountsLogin(chooser));
  }
  if (chooser.kind === 'invalid') return { invalid: true as const };

  accountChooserTotal.inc({ outcome: 'viewed' });
  const impersonating = locals.impersonatedBy != null;
  // No app picks during view-as: the switch page ends view-as, then /authorize runs as the account switched to.
  const endViewAsUrl =
    impersonating && chooser.kind === 'app'
      ? hubPath('/choose', { returnUrl: hubPath('/api/auth/oauth/authorize', chooser.params) })
      : null;
  const accounts = endViewAsUrl
    ? []
    : await listChooserAccounts(locals, getDeviceId(cookies), { includeActive: true });
  return {
    invalid: false as const,
    appName: chooser.kind === 'app' ? chooser.appName : null,
    accounts,
    impersonating,
    endViewAsUrl,
    fields: chooser.kind === 'app' ? chooser.params : { returnUrl: chooser.returnUrl },
    // The add-account sign-in, which doesn't bounce a signed-in browser and returns here. Signing in there
    // makes the new account the hub's (civitai.com's) active account.
    addAccountUrl: `/login?prompt=select_account&returnUrl=${encodeURIComponent(here)}`,
  };
};

export const actions: Actions = {
  pick: async ({ request, cookies, locals, url }) => {
    if (!locals.user || !locals.session)
      redirect(303, `/login?returnUrl=${encodeURIComponent(url.pathname)}`);
    const data = await request.formData();
    const chooser = await readChooserRequest(data.entries());
    if (!(await isChooserOn(locals))) redirect(303, switchAccountsLogin(chooser));
    if (chooser.kind === 'invalid') return fail(400, { pickError: 'invalid' as const });

    const targetUserId = Number(data.get('userId'));
    if (!Number.isInteger(targetUserId)) return fail(400, { pickError: 'invalid' as const });
    const deviceId = getDeviceId(cookies);

    if (chooser.kind === 'app') {
      const picked = await pickAccountForApp({
        cookies,
        locals,
        deviceId,
        targetUserId,
        clientId: chooser.clientId,
      });
      if (!picked.ok && 'retryAfter' in picked)
        return fail(429, { pickError: 'retry' as const, retryAfter: picked.retryAfter });
      if (!picked.ok) return fail(picked.status, { pickError: 'retry' as const });
      // Names the picked account: /authorize issues for no other, so a pick lost on the way comes back here.
      redirect(
        303,
        hubPath('/api/auth/oauth/authorize', { ...chooser.params, account: String(targetUserId) })
      );
    }

    const refuse = (status: number, outcome: string) => {
      accountChooserTotal.inc({ outcome });
      return fail(status, { pickError: 'retry' as const });
    };
    if (isUnconfirmedSession(locals.session)) return refuse(503, 'unconfirmed');
    const limit = await consumePickRateLimit(principalOf(locals));
    if (!limit.ok) {
      accountChooserTotal.inc({ outcome: 'rate_limited' });
      return fail(429, { pickError: 'retry' as const, retryAfter: limit.retryAfter });
    }
    if (targetUserId !== locals.user.id) {
      if (!deviceId) return refuse(403, 'pick_refused');
      const result = await switchToLinkedAccount({ cookies, locals }, deviceId, targetUserId);
      if (!result.ok) return refuse(result.status, 'pick_refused');
    }
    accountChooserTotal.inc({ outcome: 'switched' });
    const isAllowedOrigin = await buildPostLoginOriginCheck();
    redirect(
      303,
      buildPostLoginRedirect(chooser.returnUrl, null, url.origin, dev, isAllowedOrigin)
    );
  },
};
