import { consumeRateLimit } from '../auth/rate-limit';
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
