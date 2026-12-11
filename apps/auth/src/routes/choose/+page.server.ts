import { fail, redirect } from '@sveltejs/kit';
import { dev } from '$app/environment';
import type { Actions, PageServerLoad } from './$types';
import { db } from '$lib/server/db/db';
import { isUserFlagOn } from '$lib/server/flipt';
import { accountChooserTotal } from '$lib/server/metrics';
import { getDeviceId } from '$lib/server/auth/device';
import {
  listChooserAccounts,
  resolveSwitchTarget,
  switchToLinkedAccount,
} from '$lib/server/auth/account-switch';
import { clearChooserAuthz, issueChooserAuthz } from '$lib/server/auth/pending-authz';
import { buildPostLoginRedirect } from '$lib/server/auth/redirect';
import { NO_FRAMING } from '$lib/server/auth/same-origin';
import { isUnconfirmedSession } from '$lib/server/auth/unconfirmed-session';
import {
  ACCOUNT_CHOOSER_FLAG,
  consumePickRateLimit,
  hubPath,
  skipsConsentScreen,
  withoutSelectAccount,
} from '$lib/server/oauth/account-chooser';
import { isAppBlockOauthClientId } from '$lib/server/oauth/block-guard';
import { buildPostLoginOriginCheck } from '$lib/server/oauth/first-party';
import { resolveClientLite } from '$lib/server/oauth/model';
import { redirectUriMatches } from '$lib/server/oauth/redirect-uri';

// "Choose an account": the accounts signed in on this browser, to pick one for an app (reached from
// /authorize with prompt=select_account; the request rides along as query params) or, with only `returnUrl`,
// to switch the hub to one (the civitai.com switcher, on the hub). Behind the per-user flag
// `hub-account-chooser`; off, the page is the add-account sign-in.
//
// An app pick is handed to /authorize as a single-use record (issueChooserAuthz) and leaves the hub session
// alone. When it can't be recorded the pick is refused: the session's own account is never a stand-in.

type ChooserRequest =
  | { kind: 'switch'; returnUrl: string }
  | { kind: 'app'; params: Record<string, string>; clientId: string; appName: string }
  | { kind: 'invalid' };

/**
 * What the page was opened for. An app request must name a client whose redirect_uri is registered and
 * that has no consent screen (those apps pick on the consent page instead).
 */
async function readChooserRequest(
  source: Iterable<[string, FormDataEntryValue]>
): Promise<ChooserRequest> {
  const params: Record<string, string> = {};
  for (const [key, value] of source) if (typeof value === 'string') params[key] = value;
  const { returnUrl, userId: _userId, ...authorize } = params;
  if (!authorize.client_id) return { kind: 'switch', returnUrl: returnUrl ?? '' };

  const clientId = authorize.client_id;
  const redirectUri = authorize.redirect_uri;
  if (isAppBlockOauthClientId(clientId) || !redirectUri) return { kind: 'invalid' };
  const client = await resolveClientLite(clientId, redirectUri, 'authorize');
  if (
    !client ||
    !redirectUriMatches(client.redirectUris, redirectUri) ||
    !skipsConsentScreen(client, redirectUri)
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

/** The add-account sign-in, today's path when the chooser is off. */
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
  const principal = locals.impersonatedBy ?? locals.user.id;

  const chooser = await readChooserRequest(url.searchParams.entries());
  if (!(await isUserFlagOn(ACCOUNT_CHOOSER_FLAG, principal))) {
    accountChooserTotal.inc({ outcome: 'flag_off' });
    redirect(303, switchAccountsLogin(chooser));
  }
  if (chooser.kind === 'invalid') return { invalid: true as const };

  accountChooserTotal.inc({ outcome: 'viewed' });
  const accounts = await listChooserAccounts(locals, getDeviceId(cookies), { includeActive: true });
  return {
    invalid: false as const,
    appName: chooser.kind === 'app' ? chooser.appName : null,
    accounts,
    impersonating: locals.impersonatedBy != null,
    // Posted back with the pick: the app's authorize request, or where a switch returns to.
    fields: chooser.kind === 'app' ? chooser.params : { returnUrl: chooser.returnUrl },
    // The add-account sign-in, which doesn't bounce a signed-in browser and returns here.
    addAccountUrl: `/login?prompt=select_account&returnUrl=${encodeURIComponent(here)}`,
  };
};

export const actions: Actions = {
  // hooks.server.ts refuses a POST here that doesn't come from a hub page.
  pick: async ({ request, cookies, locals, url }) => {
    if (!locals.user || !locals.session)
      redirect(303, `/login?returnUrl=${encodeURIComponent(url.pathname)}`);
    const principal = locals.impersonatedBy ?? locals.user.id;
    const data = await request.formData();
    const chooser = await readChooserRequest(data.entries());
    if (!(await isUserFlagOn(ACCOUNT_CHOOSER_FLAG, principal)))
      redirect(303, switchAccountsLogin(chooser));
    if (chooser.kind === 'invalid') return fail(400, { pickError: 'invalid' as const });

    const refuse = (status: number, outcome: string) => {
      accountChooserTotal.inc({ outcome });
      return fail(status, { pickError: 'retry' as const });
    };
    // A session the hub accepted without reading the session store can't vouch for the pick.
    if (isUnconfirmedSession(locals.session)) return refuse(503, 'unconfirmed');
    const limit = await consumePickRateLimit(principal);
    if (!limit.ok) {
      accountChooserTotal.inc({ outcome: 'rate_limited' });
      return fail(429, { pickError: 'retry' as const, retryAfter: limit.retryAfter });
    }

    const targetUserId = Number(data.get('userId'));
    if (!Number.isInteger(targetUserId)) return fail(400, { pickError: 'invalid' as const });
    const isSessionAccount = targetUserId === locals.user.id;
    const deviceId = getDeviceId(cookies);

    if (chooser.kind === 'switch') {
      if (!isSessionAccount) {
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
    }

    const authorizeUrl = hubPath('/api/auth/oauth/authorize', chooser.params);
    if (isSessionAccount) {
      // The signed-in account (with its impersonation, if any) is what /authorize uses with no pick; drop
      // any earlier pick still in flight so it isn't spent instead.
      clearChooserAuthz(cookies);
      accountChooserTotal.inc({ outcome: 'picked_session' });
      redirect(303, authorizeUrl);
    }
    if (!deviceId) return refuse(403, 'pick_refused');
    const target = await resolveSwitchTarget(locals, deviceId, targetUserId);
    if (!target.ok) return refuse(target.status, 'pick_refused');
    const recorded = await issueChooserAuthz(cookies, {
      userId: targetUserId,
      clientId: chooser.clientId,
      principal,
      session: locals.session,
    });
    if (!recorded) return refuse(503, 'pick_refused');
    redirect(303, authorizeUrl);
  },
};
