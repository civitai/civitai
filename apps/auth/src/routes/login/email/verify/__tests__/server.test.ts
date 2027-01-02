import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Captcha from '$lib/server/auth/captcha';

const mocks = vi.hoisted(() => ({
  findOrCreateUserByEmail: vi.fn(),
  establishSession: vi.fn(),
  userExistsByEmail: vi.fn(),
  isManagedCaptchaRequired: vi.fn(),
  signupConfirmInc: vi.fn(),
  // The real isManagedCaptchaRequired, for the cases that drive it from env rather than stub its answer.
  realIsManagedCaptchaRequired: undefined as undefined | (() => boolean),
  // `$app/environment`'s `dev`: true like the shared stub, false for the cases that run the prod captcha path.
  dev: true,
}));

vi.mock('$app/environment', () => ({
  get dev() {
    return mocks.dev;
  },
}));
vi.mock('$lib/server/axiom', () => ({
  logToAxiom: async () => undefined,
  logAxiomError: async () => undefined,
  safeError: (e: unknown) => ({ message: String(e) }),
}));

vi.mock('$lib/server/db/db', () => ({ db: {} }));
vi.mock('$lib/server/redis', () => ({ getRedis: () => null }));
vi.mock('$lib/server/auth/email-tokens', () => ({
  consumeVerificationToken: vi.fn(async () => true),
}));
vi.mock('$lib/server/auth/users', () => {
  class NoAccountForEmailError extends Error {}
  class AccountSignInRefusedError extends Error {}
  return {
    findOrCreateUserByEmail: mocks.findOrCreateUserByEmail,
    userExistsByEmail: mocks.userExistsByEmail,
    NoAccountForEmailError,
    AccountSignInRefusedError,
  };
});
vi.mock('$lib/server/auth/captcha', async (importOriginal) => {
  const actual = await importOriginal<typeof Captcha>();
  mocks.realIsManagedCaptchaRequired = actual.isManagedCaptchaRequired;
  return { isManagedCaptchaRequired: mocks.isManagedCaptchaRequired };
});
vi.mock('$lib/server/auth/session', () => ({ establishSession: mocks.establishSession }));
vi.mock('$lib/server/oauth/first-party', () => ({
  buildPostLoginOriginCheck: vi.fn(async () => () => false),
}));
vi.mock('$lib/server/metrics', () => ({
  loginsTotal: { inc: vi.fn() },
  captchaVerificationsTotal: { inc: vi.fn() },
  emailSignupConfirmTotal: { inc: mocks.signupConfirmInc },
}));

import { NoAccountForEmailError, AccountSignInRefusedError } from '$lib/server/auth/users';
import { lastMethodCookieName } from '$lib/server/auth/last-method';
import { GET } from '../+server';

const cookies = { get: vi.fn(), set: vi.fn() };
const lastMethodWrites = () =>
  cookies.set.mock.calls.filter(([name]) => name === lastMethodCookieName());

async function visit(email: string) {
  const url = new URL('https://auth.civitai.com/login/email/verify');
  url.searchParams.set('token', 't');
  url.searchParams.set('email', email);
  try {
    await GET({ url, cookies } as never);
  } catch (e) {
    return e as { status: number; location: string };
  }
  throw new Error('expected a redirect');
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findOrCreateUserByEmail.mockResolvedValue({ id: 1 });
  mocks.establishSession.mockResolvedValue(undefined);
  mocks.userExistsByEmail.mockResolvedValue(false);
  mocks.isManagedCaptchaRequired.mockReturnValue(false);
  mocks.dev = true;
});

describe('magic-link landing', () => {
  it('lets a plain address create an account', async () => {
    await visit('new@ok.test');

    expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledWith('new@ok.test', {
      allowCreate: true,
      lastMethod: null,
    });
  });

  it.each(['"new"@ok.test', 'new@ｏｋ.test'])(
    'lets %j sign in only to an account that already has it',
    async (email) => {
      await visit(email);

      expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledWith(expect.any(String), {
        allowCreate: false,
        lastMethod: null,
      });
    }
  );

  it('sends a link with no matching account back to sign-in', async () => {
    mocks.findOrCreateUserByEmail.mockRejectedValue(new NoAccountForEmailError());

    const result = await visit('"new"@ok.test');

    expect(result).toMatchObject({ status: 302, location: '/login?error=Verification' });
  });
});

describe('magic-link landing when new accounts must pass the managed captcha', () => {
  beforeEach(() => mocks.isManagedCaptchaRequired.mockReturnValue(true));

  it('sends a new address to the captcha step without creating its account', async () => {
    const result = await visit('new@ok.test');

    expect(result).toMatchObject({
      status: 302,
      location: '/login/email/confirm?token=t&email=new%40ok.test',
    });
    expect(mocks.findOrCreateUserByEmail).not.toHaveBeenCalled();
    expect(mocks.establishSession).not.toHaveBeenCalled();
    expect(mocks.signupConfirmInc.mock.calls).toEqual([[{ step: 'sent_to_confirm' }]]);
  });

  it('signs an address that already has an account straight in', async () => {
    mocks.userExistsByEmail.mockResolvedValue(true);

    await visit('ada@ok.test');

    expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledWith('ada@ok.test', {
      allowCreate: true,
      lastMethod: null,
    });
    expect(mocks.establishSession).toHaveBeenCalledTimes(1);
    expect(mocks.signupConfirmInc).not.toHaveBeenCalled();
  });
});

// The real decision, driven from env with both widgets configured (as wherever the login fallback runs):
// only AUTH_SIGNUP_MANAGED_CAPTCHA set to exactly 'true' sends a new address to the confirm step.
describe('magic-link landing with both widgets configured, by signup flag', () => {
  const ENV = [
    'CF_INVISIBLE_TURNSTILE_SECRET',
    'CF_MANAGED_TURNSTILE_SECRET',
    'CF_MANAGED_TURNSTILE_SITEKEY',
    'AUTH_SIGNUP_MANAGED_CAPTCHA',
  ];

  beforeEach(() => {
    mocks.dev = false;
    mocks.isManagedCaptchaRequired.mockImplementation(() => mocks.realIsManagedCaptchaRequired!());
    process.env.CF_INVISIBLE_TURNSTILE_SECRET = 'inv-secret';
    process.env.CF_MANAGED_TURNSTILE_SECRET = 'man-secret';
    process.env.CF_MANAGED_TURNSTILE_SITEKEY = 'managed-site-key';
  });
  afterEach(() => {
    for (const name of ENV) delete process.env[name];
  });

  it.each([
    ['unset', undefined],
    ['TRUE', 'TRUE'],
    ['1', '1'],
  ])('creates a new address directly with the flag %s', async (_label, value) => {
    if (value !== undefined) process.env.AUTH_SIGNUP_MANAGED_CAPTCHA = value;

    const result = await visit('new@ok.test');

    expect(result).toMatchObject({ status: 302, location: '/' });
    expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledWith('new@ok.test', {
      allowCreate: true,
      lastMethod: null,
    });
    expect(mocks.establishSession).toHaveBeenCalledTimes(1);
    expect(mocks.signupConfirmInc).not.toHaveBeenCalled();
  });

  it("sends a new address to the confirm step with the flag 'true'", async () => {
    process.env.AUTH_SIGNUP_MANAGED_CAPTCHA = 'true';

    const result = await visit('new@ok.test');

    expect(result).toMatchObject({
      status: 302,
      location: '/login/email/confirm?token=t&email=new%40ok.test',
    });
    expect(mocks.findOrCreateUserByEmail).not.toHaveBeenCalled();
    expect(mocks.signupConfirmInc.mock.calls).toEqual([[{ step: 'sent_to_confirm' }]]);
  });

  it("creates a new address directly with the flag 'true' but no managed sitekey", async () => {
    process.env.AUTH_SIGNUP_MANAGED_CAPTCHA = 'true';
    delete process.env.CF_MANAGED_TURNSTILE_SITEKEY;

    const result = await visit('new@ok.test');

    expect(result).toMatchObject({ status: 302, location: '/' });
    expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledTimes(1);
  });

  it("creates a new address directly with the flag 'true' but no managed secret", async () => {
    process.env.AUTH_SIGNUP_MANAGED_CAPTCHA = 'true';
    delete process.env.CF_MANAGED_TURNSTILE_SECRET;

    const result = await visit('new@ok.test');

    expect(result).toMatchObject({ status: 302, location: '/' });
    expect(mocks.findOrCreateUserByEmail).toHaveBeenCalledTimes(1);
  });
});

describe('remembering the sign-in method', () => {
  it('records email once the session is established', async () => {
    await visit('new@ok.test');
    expect(lastMethodWrites().map(([, value]) => value)).toEqual(['email']);
  });

  it('records nothing when the session cannot be established', async () => {
    mocks.establishSession.mockRejectedValue(new Error('refused'));
    expect(await visit('new@ok.test')).toMatchObject({ message: 'refused' });
    expect(lastMethodWrites()).toEqual([]);
  });

  it('records nothing when the account may not sign in', async () => {
    mocks.findOrCreateUserByEmail.mockRejectedValue(new AccountSignInRefusedError());
    expect(await visit('new@ok.test')).toMatchObject({ location: '/login?error=SystemAccount' });
    expect(lastMethodWrites()).toEqual([]);
  });
});
