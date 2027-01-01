import { fail, redirect } from '@sveltejs/kit';
import { SYNC_PARAM } from '@civitai/auth';
import type { Actions, PageServerLoad } from './$types';
import { normalizeEmailAddress } from '$lib/server/auth/blocklist';
import {
  captchaManagedSiteKey,
  isManagedCaptchaRequired,
  verifyCaptchaToken,
} from '$lib/server/auth/captcha';
import { consumeVerificationToken } from '$lib/server/auth/email-tokens';
import { signInByEmail } from '$lib/server/auth/email-sign-in';
import { getClientIp } from '$lib/server/auth/request';
import { emailSignupConfirmTotal } from '$lib/server/metrics';

/** The verified link's fields, or null when its token does not check out. */
async function readLink(params: { get(name: string): unknown }) {
  const token = String(params.get('token') ?? '');
  const email = normalizeEmailAddress(String(params.get('email') ?? ''));
  if (!token || !email || !(await consumeVerificationToken(email, token))) return null;
  const sync = params.get(SYNC_PARAM);
  return {
    token,
    email,
    returnUrl: String(params.get('returnUrl') ?? '/'),
    sync: sync ? String(sync) : null,
  };
}

// The last step of an email sign-up: the managed captcha, then the account.
export const load: PageServerLoad = async ({ url }) => {
  const link = await readLink(url.searchParams);
  if (!link) redirect(302, '/login?error=Verification');
  // Same decision as the action below: no widget when the action would not check its token.
  const turnstileManagedSiteKey = isManagedCaptchaRequired()
    ? captchaManagedSiteKey() ?? null
    : null;
  return { link, turnstileManagedSiteKey };
};

export const actions: Actions = {
  default: async ({ request, url, cookies }) => {
    const data = await request.formData();
    const link = await readLink(data);
    if (!link) redirect(303, '/login?error=Verification');

    if (isManagedCaptchaRequired()) {
      const token = data.get('cf-turnstile-response')?.toString();
      const ip = getClientIp(request) ?? undefined;
      if (!(await verifyCaptchaToken(token, ip, { mode: 'managed', flow: 'confirm' }))) {
        return fail(400, { captcha: true });
      }
    }

    return signInByEmail(link.email, {
      cookies,
      returnUrl: link.returnUrl,
      sync: link.sync,
      origin: url.origin,
      status: 303,
      onCreate: () => emailSignupConfirmTotal.inc({ step: 'created' }),
    });
  },
};
