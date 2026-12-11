import { redirect, fail, error } from '@sveltejs/kit';
import type { PageServerLoad, Actions } from './$types';
import { TokenScope } from '@civitai/auth/token-scope';
import { db } from '$lib/server/db/db';
import {
  carriesNonUserScope,
  hasScope,
  parseScopeRequest,
  scopeLabelEntries,
} from '$lib/server/oauth/scope';
import { getGrantedScope } from '$lib/server/oauth/granted-scope';
import { isGlobalFlagOn, isUserFlagOn } from '$lib/server/flipt';
import { DEFAULT_CAP_FLAG } from '$lib/server/oauth/constants';
import { parsePrompt } from '$lib/server/oauth/prompt';
import { clientErrorUrl, redirectUriMatches } from '$lib/server/oauth/redirect-uri';
import { isAppBlockOauthClientId } from '$lib/server/oauth/block-guard';
import { getDeviceId } from '$lib/server/auth/device';
import {
  listChooserAccounts,
  resolveSwitchTarget,
  switchToLinkedAccount,
} from '$lib/server/auth/account-switch';
import {
  clearChooserAuthz,
  issueChooserAuthz,
  peekChooserAuthz,
} from '$lib/server/auth/pending-authz';
import { isUnconfirmedSession } from '$lib/server/auth/unconfirmed-session';
import { ACCOUNT_CHOOSER_FLAG, consumePickRateLimit } from '$lib/server/oauth/account-chooser';
import { NO_FRAMING } from '$lib/server/auth/same-origin';
import type { SimpleBuzzLimit } from '@civitai/auth/buzz-limit';
import {
  isOfflineGrantOn,
  offlineCapInitial,
  parseOfflineBuzzCap,
  readConsentForOffline,
} from '$lib/server/oauth/offline-grant';
import { offlineAllowedForClient } from '$lib/server/oauth/listing-offline';

// Consent screen for the OAuth authorization_code flow. The §D /authorize endpoint redirects here
// (303) when a user has no stored consent for the requested (client, scope). Approve POSTs straight
// back to /api/auth/oauth/authorize with `approved=true` (that endpoint issues the code + redirects to
// the client); Deny bounces to the client's redirect_uri with `error=access_denied`. Ported from the
// main app's React src/pages/login/oauth/authorize.tsx. Buzz spend-limit control is deferred (§E
// fast-follow). First-party trusted clients skip this screen entirely (Phase 2).

// Authorization params we forward verbatim into the hidden Approve form so the code-issuing POST sees
// the same request. `nonce` is included so the OIDC nonce survives the consent round-trip (the old
// React page dropped it — fixed here).
const AUTH_PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'state',
  'code_challenge',
  'code_challenge_method',
  'nonce',
] as const;

export const load: PageServerLoad = async ({ url, locals, cookies, setHeaders }) => {
  setHeaders(NO_FRAMING);
  // Must be signed in to consent — bounce to login and return here afterward.
  if (!locals.user) {
    redirect(303, `/login?returnUrl=${encodeURIComponent(url.pathname + url.search)}`);
  }

  const params: Record<string, string> = {};
  for (const key of AUTH_PARAMS) {
    const value = url.searchParams.get(key);
    if (value !== null) params[key] = value;
  }

  const clientId = params.client_id;
  // App-block clients can never drive the interactive flow (mirrors the endpoint's A1 gate).
  if (!clientId || isAppBlockOauthClientId(clientId)) {
    return { invalid: true as const };
  }

  const client = await db
    .selectFrom('OauthClient')
    .select(['id', 'name', 'description', 'logoUrl', 'isVerified', 'redirectUris'])
    .where('id', '=', clientId)
    .executeTakeFirst();
  if (!client) return { invalid: true as const };

  // Validate redirect_uri up front so neither the page nor Deny can bounce to an unregistered URI.
  if (!params.redirect_uri || !redirectUriMatches(client.redirectUris, params.redirect_uri)) {
    return { invalid: true as const };
  }

  // A bitmask or scope names (the endpoint accepts both). UserRead is the forced baseline — reflect it in
  // the displayed + submitted scope.
  const requested = parseScopeRequest(url.searchParams.get('scope'));
  if (!requested) return { invalid: true as const };

  // The account this page shows and approves as: the one picked on it (flag `hub-account-chooser`), else
  // the signed-in account. Approve names it, and /authorize spends the pick.
  const principal = locals.impersonatedBy ?? locals.user.id;
  const picked = (await isUserFlagOn(ACCOUNT_CHOOSER_FLAG, principal))
    ? await peekChooserAuthz(cookies, { clientId, session: locals.session, principal })
    : null;
  const viewer = picked ?? locals.user.id;
  const scope = requested.scope | TokenScope.UserRead;
  if (carriesNonUserScope(scope)) return { invalid: true as const };
  // On a step-up, mark what this client has not been granted before. A first consent marks nothing.
  const granted = await getGrantedScope(viewer, clientId);
  const scopes = scopeLabelEntries(scope).map(({ bit, label }) => ({
    label,
    isNew: granted !== null && !hasScope(granted, bit),
  }));

  // An app that can spend Buzz on AI generation and has no Buzz limit on its consent is held to a
  // default daily limit (flag `oauth-default-cap`), so the page says so. Off, the page is unchanged.
  const defaultBuzzLimitNotice =
    hasScope(scope, TokenScope.AIServicesWrite) &&
    (await isGlobalFlagOn(DEFAULT_CAP_FLAG)) &&
    !(await consentHasBuzzLimit(viewer, clientId));

  // Offline access (flag `oauth-offline-grant`; offline-grant.ts): the "Stay connected while you're
  // away" line, ticked only when this app already holds the grant (`granted`), with a Buzz cap
  // prefilled per offlineCapInitial (`custom`: a current cap the fields cannot show, kept unless the
  // user sets one). Off, the page is unchanged.
  let offline: { cap: SimpleBuzzLimit | null; custom: boolean; granted: boolean } | null = null;
  const offlineParams: Record<string, string> = {};
  // A listed connect client whose approved listing does not declare offline access gets no line
  // (listing-offline.ts), matching what /authorize will do with the request.
  if (
    requested.offlineAccess &&
    (await isOfflineGrantOn()) &&
    (await offlineAllowedForClient(clientId))
  ) {
    const proposed = parseOfflineBuzzCap(
      url.searchParams.get('offline_buzz_limit') ?? undefined,
      url.searchParams.get('offline_buzz_period') ?? undefined
    );
    if (proposed === 'invalid') return { invalid: true as const };
    const consent = await readConsentForOffline(viewer, clientId);
    const { initial, custom } = offlineCapInitial(consent?.offlineCap ?? null, proposed);
    offline = { cap: initial, custom, granted: consent?.offlineGrantedAt != null };
    // Carried so a switch of account reloads this page with the app's proposal intact.
    for (const key of ['offline_buzz_limit', 'offline_buzz_period'] as const) {
      const value = url.searchParams.get(key);
      if (value !== null) offlineParams[key] = value;
    }
  }

  // Hidden-field values for the Approve form (normalized scope incl. UserRead, keeping an `openid`
  // request so the id_token survives the round-trip, and `offline_access` while the offline line is
  // shown). Typed as a Record so the page can read individual keys (client_id/redirect_uri/state) for
  // the Deny form.
  const scopeParam = [requested.openid && 'openid', offline && 'offline_access', String(scope)]
    .filter(Boolean)
    .join(' ');
  const formParams: Record<string, string> = { ...params, ...offlineParams, scope: scopeParam };

  // prompt=select_account: the client asked for the account picker, so it opens straight away and shows
  // even with one account, with a way to sign in to another.
  const selectAccount = parsePrompt(url.searchParams.get('prompt')).has('select_account');

  // Account selector: the browser's linked accounts (device set), so the user can authorize as a
  // different account than the active session. Only materialized at ≥2 accounts (lazy device set), so a
  // single-account browser yields an empty list → no picker, current account auto-selected (unless
  // select_account asked for it, which always lists the signed-in account).
  // Display only — switching is authorized server-side against the device set (see the `switch` action).
  const listed = await listChooserAccounts(locals, getDeviceId(cookies), {
    includeActive: selectAccount,
    minAccounts: selectAccount ? 0 : 2,
  });
  const accounts = listed.map((account) => ({ ...account, active: account.userId === viewer }));

  return {
    invalid: false as const,
    client: {
      name: client.name,
      description: client.description,
      logoUrl: client.logoUrl,
      isVerified: client.isVerified,
    },
    scopes,
    defaultBuzzLimitNotice,
    offline,
    params: formParams,
    account: viewer,
    accounts,
    selectAccount,
    // For select_account: the login page's add-account mode, returning here once the new account is
    // signed in, so the picker can offer one this browser hasn't used.
    addAccountUrl: selectAccount
      ? `/login?prompt=select_account&returnUrl=${encodeURIComponent(url.pathname + url.search)}`
      : null,
  };
};

export const actions: Actions = {
  // Switch — authorize as a different linked account, then reload the consent screen as that account so
  // Approve issues the code for it. Requires an active session and the same membership rule as
  // /api/auth/switch. All the original auth params are forwarded as hidden fields and copied back onto the
  // consent redirect so the in-flight request survives the round-trip. With flag `hub-account-chooser` on,
  // the account is a pick for this app (the hub session stays as it is); off, the hub session is switched.
  // hooks.server.ts refuses a POST here that doesn't come from a hub page.
  switch: async ({ request, cookies, locals, url }) => {
    if (!locals.user) error(401, 'active session required');
    const data = await request.formData();
    const deviceId = getDeviceId(cookies);
    const targetUserId = Number(data.get('userId'));
    if (!deviceId || !Number.isFinite(targetUserId)) return fail(400, { switchError: true });

    const principal = locals.impersonatedBy ?? locals.user.id;
    if (await isUserFlagOn(ACCOUNT_CHOOSER_FLAG, principal)) {
      const session = locals.session;
      if (!session || isUnconfirmedSession(session)) return fail(503, { switchError: true });
      const limit = await consumePickRateLimit(principal);
      if (!limit.ok) return fail(429, { switchError: true, retryAfter: limit.retryAfter });
      if (targetUserId === locals.user.id) {
        clearChooserAuthz(cookies);
      } else {
        const target = await resolveSwitchTarget(locals, deviceId, targetUserId);
        if (!target.ok) return fail(target.status, { switchError: true });
        const clientId = String(data.get('client_id') ?? '');
        const pick = { userId: targetUserId, clientId, principal, session };
        if (!clientId || !(await issueChooserAuthz(cookies, pick, { consentPage: true })))
          return fail(503, { switchError: true });
      }
    } else if (targetUserId !== locals.user.id) {
      const result = await switchToLinkedAccount({ cookies, locals }, deviceId, targetUserId);
      if (!result.ok) return fail(result.status, { switchError: true });
    }

    // Reload the consent screen with the original request intact (everything except our `userId` field).
    const consentUrl = new URL('/login/oauth/authorize', url.origin);
    for (const [key, value] of data.entries()) {
      if (key !== 'userId' && typeof value === 'string') consentUrl.searchParams.set(key, value);
    }
    redirect(303, consentUrl.toString());
  },

  // Deny — bounce to the client with access_denied. Re-validate redirect_uri against the client so a
  // tampered hidden field can't turn this into an open redirect.
  deny: async ({ request }) => {
    const data = await request.formData();
    const clientId = String(data.get('client_id') ?? '');
    const redirectUri = String(data.get('redirect_uri') ?? '');
    const state = String(data.get('state') ?? '');

    const client = clientId
      ? await db
          .selectFrom('OauthClient')
          .select(['redirectUris'])
          .where('id', '=', clientId)
          .executeTakeFirst()
      : undefined;
    if (!client || !redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) {
      return fail(400, { denyError: true });
    }

    redirect(
      303,
      clientErrorUrl(
        redirectUri,
        state,
        'access_denied',
        'The user denied the authorization request'
      )
    );
  },
};

/** Whether the user's consent for this app sets a Buzz limit (a non-empty `buzzLimit`). */
async function consentHasBuzzLimit(userId: number, clientId: string): Promise<boolean> {
  const row = await db
    .selectFrom('OauthConsent')
    .select(['buzzLimit'])
    .where('userId', '=', userId)
    .where('clientId', '=', clientId)
    .executeTakeFirst();
  return Array.isArray(row?.buzzLimit) && row.buzzLimit.length > 0;
}
