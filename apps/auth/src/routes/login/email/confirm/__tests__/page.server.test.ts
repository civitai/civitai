import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real captcha module against a fake Cloudflare: a token verifies only with the secret of the
// widget that issued it, which is what makes an invisible-widget token useless where managed is required.
vi.mock('$app/environment', () => ({ dev: false }));

const mocks = vi.hoisted(() => ({
  consumeVerificationToken: vi.fn(),
  findOrCreateUserByEmail: vi.fn(),
  establishSession: vi.fn(),
}));

vi.mock('$lib/server/db/db', () => ({ db: {} }));
vi.mock('$lib/server/redis', () => ({ getRedis: () => null }));
vi.mock('$lib/server/axiom', () => ({
  logToAxiom: async () => undefined,
  logAxiomError: async () => undefined,
  safeError: (e: unknown) => ({ message: String(e) }),
}));
vi.mock('$lib/server/auth/email-tokens', () => ({
  consumeVerificationToken: mocks.consumeVerificationToken,
}));
vi.mock('$lib/server/auth/users', () => {
  class NoAccountForEmailError extends Error {}
  class AccountSignInRefusedError extends Error {}
  return {
    findOrCreateUserByEmail: mocks.findOrCreateUserByEmail,
    NoAccountForEmailError,
    AccountSignInRefusedError,
  };
});
vi.mock('$lib/server/auth/session', () => ({ establishSession: mocks.establishSession }));
vi.mock('$lib/server/oauth/first-party', () => ({
  buildPostLoginOriginCheck: vi.fn(async () => () => false),
}));

import { captchaVerificationsTotal, emailSignupConfirmTotal, register } from '$lib/server/metrics';
import { actions, load } from '../+page.server';

async function samples(name: string) {
  const metric = (await register.getMetricsAsJSON()).find((m) => m.name === name);
  return (metric?.values ?? [])
    .filter((v) => v.value > 0)
    .map((v) => ({ ...v.labels, value: v.value }));
}

const SECRET = { invisible: 'invisible-secret', managed: 'managed-secret' };
const ISSUED_BY: Record<string, string> = {
  'invisible-widget-token': SECRET.invisible,
  'managed-widget-token': SECRET.managed,
};

const siteverify = vi.fn(async (_url: string, init: RequestInit) => {
  const { secret, response } = JSON.parse(String(init.body));
  return new Response(
    JSON.stringify({
      success: ISSUED_BY[response] === secret,
      hostname: 'auth.civitai.com',
      action: 'login',
    })
  );
});

async function submit(fields: Record<string, string>) {
  const form = new FormData();
  form.set('token', 'link-token');
  form.set('email', 'new@ok.test');
  form.set('returnUrl', '/');
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  try {
    return await actions.default({
      request: new Request('https://auth.civitai.com/login/email/confirm', {
        method: 'POST',
        body: form,
      }),
      url: new URL('https://auth.civitai.com/login/email/confirm'),
      cookies: { get: vi.fn(), set: vi.fn() },
    } as never);
  } catch (e) {
    return e as { status: number; location: string };
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ORIGIN = 'https://auth.civitai.com';
  process.env.CF_INVISIBLE_TURNSTILE_SECRET = SECRET.invisible;
  process.env.CF_INVISIBLE_TURNSTILE_SITEKEY = 'invisible-sitekey';
  process.env.CF_MANAGED_TURNSTILE_SECRET = SECRET.managed;
  process.env.CF_MANAGED_TURNSTILE_SITEKEY = 'managed-sitekey';
  // The signup step is opt-in; these cases exercise it switched on. The off cases delete it.
  process.env.AUTH_SIGNUP_MANAGED_CAPTCHA = 'true';
  vi.stubGlobal('fetch', siteverify);
  mocks.consumeVerificationToken.mockResolvedValue(true);
  // A new address: the account is created by this call.
  mocks.findOrCreateUserByEmail.mockImplementation(
    async (_email: string, opts: { onCreate?: () => void }) => {
      opts.onCreate?.();
      return { id: 1 };
    }
  );
  mocks.establishSession.mockResolvedValue(undefined);
  captchaVerificationsTotal.reset();
  emailSignupConfirmTotal.reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const name of [
    'ORIGIN',
    'CF_INVISIBLE_TURNSTILE_SECRET',
    'CF_INVISIBLE_TURNSTILE_SITEKEY',
    'CF_MANAGED_TURNSTILE_SECRET',
    'CF_MANAGED_TURNSTILE_SITEKEY',
    'AUTH_SIGNUP_MANAGED_CAPTCHA',
  ])
    delete process.env[name];
});

const open = async (query: string) => {
  try {
    return await load({
      url: new URL(`https://auth.civitai.com/login/email/confirm?${query}`),
    } as never);
  } catch (e) {
    return e as { status: number; location: string };
  }
};

describe('opening the confirm page', () => {
  it('sends a link that does not verify back to sign-in', async () => {
    mocks.consumeVerificationToken.mockResolvedValue(false);

    expect(await open('token=bad&email=new%40ok.test')).toMatchObject({
      status: 302,
      location: '/login?error=Verification',
    });
  });

  it('shows the link and the managed widget for a link that verifies', async () => {
    expect(await open('token=link-token&email=new%40ok.test&returnUrl=%2Fmodels')).toEqual({
      link: { token: 'link-token', email: 'new@ok.test', returnUrl: '/models', sync: null },
      turnstileManagedSiteKey: 'managed-sitekey',
    });
  });
});

describe('creating an account from a magic link', () => {
  it('refuses a token from the invisible widget and creates nothing', async () => {
    const result = await submit({ 'cf-turnstile-response': 'invisible-widget-token' });

    expect(result).toMatchObject({ status: 400, data: { captcha: true } });
    expect(mocks.findOrCreateUserByEmail).not.toHaveBeenCalled();
    expect(await samples('hub_email_signup_confirm_total')).toEqual([]);
    expect(await samples('hub_captcha_verifications_total')).toEqual([
      { result: 'siteverify_failed', mode: 'managed', flow: 'confirm', value: 1 },
    ]);
  });

  it('refuses a submit with no token', async () => {
    const result = await submit({});

    expect(result).toMatchObject({ status: 400, data: { captcha: true } });
    expect(mocks.findOrCreateUserByEmail).not.toHaveBeenCalled();
  });

  it('creates the account and signs it in with a managed-widget token', async () => {
    const result = await submit({
      'cf-turnstile-response': 'managed-widget-token',
      returnUrl: '/models',
    });

    expect(result).toMatchObject({ status: 303, location: '/models' });
    expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledWith('new@ok.test', {
      allowCreate: true,
      lastMethod: null,
      onCreate: expect.any(Function),
    });
    expect(await samples('hub_email_signup_confirm_total')).toEqual([
      { step: 'created', value: 1 },
    ]);
    expect(await samples('hub_captcha_verifications_total')).toEqual([
      { result: 'success', mode: 'managed', flow: 'confirm', value: 1 },
    ]);
    expect(mocks.establishSession).toHaveBeenCalledWith(
      expect.anything(),
      { id: 1 },
      {
        returnUrl: '/models',
      }
    );
  });

  it('does not count an account that already existed by the time the captcha passed', async () => {
    mocks.findOrCreateUserByEmail.mockResolvedValue({ id: 1 });

    const result = await submit({ 'cf-turnstile-response': 'managed-widget-token' });

    expect(result).toMatchObject({ status: 303, location: '/' });
    expect(await samples('hub_email_signup_confirm_total')).toEqual([]);
  });

  it('sends a link that does not verify back to sign-in without checking the captcha', async () => {
    mocks.consumeVerificationToken.mockResolvedValue(false);

    const result = await submit({ 'cf-turnstile-response': 'managed-widget-token' });

    expect(result).toMatchObject({ status: 303, location: '/login?error=Verification' });
    expect(siteverify).not.toHaveBeenCalled();
    expect(mocks.findOrCreateUserByEmail).not.toHaveBeenCalled();
  });

  it('creates the account without a captcha when the managed widget is not configured', async () => {
    delete process.env.CF_MANAGED_TURNSTILE_SECRET;

    const result = await submit({});

    expect(result).toMatchObject({ status: 303, location: '/' });
    expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledTimes(1);
  });
});

// Both widgets configured, as wherever the login fallback runs, but the signup flag not set to exactly
// 'true': the page renders no widget and the action creates the account without asking for a token.
describe.each([
  ['unset', undefined],
  ['TRUE', 'TRUE'],
  ['1', '1'],
])('with both widgets configured and the signup flag %s', (_label, value) => {
  beforeEach(() => {
    if (value === undefined) delete process.env.AUTH_SIGNUP_MANAGED_CAPTCHA;
    else process.env.AUTH_SIGNUP_MANAGED_CAPTCHA = value;
  });

  it('opens the page without the managed widget', async () => {
    expect(await open('token=link-token&email=new%40ok.test')).toEqual({
      link: { token: 'link-token', email: 'new@ok.test', returnUrl: '/', sync: null },
      turnstileManagedSiteKey: null,
    });
  });

  it('creates the account without checking a captcha', async () => {
    const result = await submit({});

    expect(result).toMatchObject({ status: 303, location: '/' });
    expect(siteverify).not.toHaveBeenCalled();
    expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledTimes(1);
  });
});
