import { redirect } from '@sveltejs/kit';
import type { Cookies } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { parsePlainEmailAddress } from '@civitai/auth/plain-email';
import { addressparser } from '@civitai/email';
import {
  findOrCreateUserByEmail,
  NoAccountForEmailError,
  SystemAccountSignInError,
} from '$lib/server/auth/users';
import { establishSession } from '$lib/server/auth/session';
import { readLastMethod, rememberLastMethod } from '$lib/server/auth/last-method';
import { buildPostLoginRedirect } from '$lib/server/auth/redirect';
import { buildPostLoginOriginCheck } from '$lib/server/oauth/first-party';
import { loginsTotal } from '$lib/server/metrics';

/** Signs in (or creates) the owner of a verified magic link, then redirects to the destination. Always throws. */
export async function signInByEmail(
  email: string,
  {
    cookies,
    returnUrl,
    sync,
    origin,
    status,
    onCreate,
  }: {
    cookies: Cookies;
    returnUrl: string;
    sync: string | null;
    origin: string;
    status: 302 | 303;
    /** Called once when this sign-in created the account. */
    onCreate?: () => void;
  }
): Promise<never> {
  // Same rule as the send path: only a plain address may start a new account.
  const allowCreate = parsePlainEmailAddress(email, addressparser) !== null;
  const user = await findOrCreateUserByEmail(email, {
    allowCreate,
    lastMethod: readLastMethod(cookies),
    onCreate,
  }).catch((e) => {
    if (e instanceof SystemAccountSignInError) redirect(status, '/login?error=SystemAccount');
    if (e instanceof NoAccountForEmailError) redirect(status, '/login?error=Verification');
    throw e;
  });
  await establishSession(cookies, user, { returnUrl });
  rememberLastMethod(cookies, 'email');

  // Count the successful email login (best-effort; never blocks the redirect).
  loginsTotal.inc({ provider: 'email' });

  const isAllowedOrigin = await buildPostLoginOriginCheck();
  redirect(status, buildPostLoginRedirect(returnUrl, sync, origin, dev, isAllowedOrigin));
}
