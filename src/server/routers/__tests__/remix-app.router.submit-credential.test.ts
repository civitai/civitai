import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * `remixApp.submit` files user-written app code for moderator review, so it takes the App Blocks
 * author credential rule: a session (or the `civitai login` token), never a personal API key. The
 * gate runs before the input is parsed, so an empty input tells the two apart: a refused credential
 * answers FORBIDDEN, an accepted one goes on to the schema's BAD_REQUEST.
 */

const h = vi.hoisted(() => ({ submitUserRemixApp: vi.fn(async () => ({ ok: true })) }));
vi.mock('~/server/services/remix-app.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  submitUserRemixApp: h.submitUserRemixApp,
}));

const { remixAppRouter } = await import('~/server/routers/remix-app.router');

const user = {
  id: 42,
  isModerator: false,
  onboarding: OnboardingSteps.Buzz,
  emailVerified: new Date('2026-01-01'),
  muted: false,
};
const caller = (credential: Record<string, unknown> = {}) =>
  remixAppRouter.createCaller({
    user,
    acceptableOrigin: true,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    features: {
      remixApps: true,
      remixAppsUserCode: true,
      remixAppBuilder: true,
      trpcFlagGuardPerRequest: true,
    },
    domain: 'green',
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    ...credential,
  } as never);

const fullPersonalKey = {
  apiKeyId: 9,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 9 },
  tokenScope: TokenScope.Full,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('remixApp.submit credential', () => {
  it('refuses a Full personal API key before anything is parsed or filed', async () => {
    await expect(caller(fullPersonalKey).submit({} as never)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        "Personal API keys can't submit or manage apps or request App Blocks access. Run `civitai login` (or use the website) and try again.",
    });
    expect(h.submitUserRemixApp).not.toHaveBeenCalled();
  });

  it('lets a session past the credential gate, on to input validation', async () => {
    await expect(caller().submit({} as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(h.submitUserRemixApp).not.toHaveBeenCalled();
  });
});
