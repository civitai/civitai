import { error, redirect } from '@sveltejs/kit';
import { SYNC_PARAM } from '@civitai/auth';
import { parsePlainEmailAddress } from '@civitai/auth/plain-email';
import { addressparser } from '@civitai/email';
import type { RequestHandler } from './$types';
import { normalizeEmailAddress } from '$lib/server/auth/blocklist';
import { isManagedCaptchaRequired } from '$lib/server/auth/captcha';
import { consumeVerificationToken } from '$lib/server/auth/email-tokens';
import { signInByEmail } from '$lib/server/auth/email-sign-in';
import { userExistsByEmail } from '$lib/server/auth/users';
import { emailSignupConfirmTotal } from '$lib/server/metrics';

// Magic-link landing: validate the token, then sign in, or (when the managed signup step is on) send a
// new address to the captcha confirm step.
export const GET: RequestHandler = async ({ url, cookies }) => {
  const token = url.searchParams.get('token');
  // Must be the same normalizer the send path stores with: `VerificationToken.identifier` is plain
  // text, so lowercasing a local part the sender preserved makes every such link unmatchable.
  const emailParam = url.searchParams.get('email');
  const email = emailParam ? normalizeEmailAddress(emailParam) : undefined;
  const returnUrl = url.searchParams.get('returnUrl') ?? '/';
  const sync = url.searchParams.get(SYNC_PARAM);

  if (!token || !email) error(400, 'Invalid verification link');

  const valid = await consumeVerificationToken(email, token);
  if (!valid) redirect(302, '/login?error=Verification');

  // When isManagedCaptchaRequired(), a new account is created only after the managed captcha; otherwise
  // it is created here. Decided here, after the inbox owner opened the link, so the send step answers
  // the same whether or not the address has an account.
  if (
    isManagedCaptchaRequired() &&
    parsePlainEmailAddress(email, addressparser) !== null &&
    !(await userExistsByEmail(email))
  ) {
    emailSignupConfirmTotal.inc({ step: 'sent_to_confirm' });
    redirect(302, `/login/email/confirm?${url.searchParams}`);
  }

  return signInByEmail(email, { cookies, returnUrl, sync, origin: url.origin, status: 302 });
};
