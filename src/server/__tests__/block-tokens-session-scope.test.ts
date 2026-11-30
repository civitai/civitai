import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import type * as AppBlocksFlag from '~/server/services/app-blocks-flag';
import type * as DevTunnelService from '~/server/services/blocks/dev-tunnel.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { env } from '~/env/server';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// `getServerAuthSession` is deliberately unmocked: the guard reads the `req.context` it
// populates, so mocking it would make these tests vacuous.
const { hubSession, bearerSession, checkRateLimit, sign, activeTunnel, devFlags, pageFlags } =
  vi.hoisted(() => ({
    hubSession: { current: null as null | { user: Record<string, unknown> } },
    bearerSession: vi.fn(),
    checkRateLimit: vi.fn(),
    sign: vi.fn(),
    // The caller's active dev-tunnel session, as `getActiveDevTunnel` would read it.
    activeTunnel: { current: null as null | Record<string, unknown> },
    // The author / dev-tunnel / unsubmitted-spend gates of the preview mint.
    devFlags: { on: false },
    // The page surface's own flag (`appBlocksPages`).
    pageFlags: { on: false },
  }));

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/auth/bearer-token', () => ({ getSessionFromBearerToken: bearerSession }));
vi.mock('~/server/auth/session-client', () => ({
  getHubSession: vi.fn(async () => hubSession.current),
  maybeRollHubCookie: vi.fn(async () => undefined),
  sessionClient: { getSessionUserById: vi.fn(async () => null) },
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlags: vi.fn(() => ({
    appBlocks: true,
    canViewNsfw: false,
    ...(pageFlags.on ? { appBlocksPages: true } : {}),
  })),
}));
vi.mock('~/server/services/app-blocks-flag', async (importOriginal) => ({
  ...(await importOriginal<typeof AppBlocksFlag>()),
  isAppBlocksAuthorEnabled: vi.fn(async () => devFlags.on),
  isAppBlocksDevTunnelEnabled: vi.fn(async () => devFlags.on),
  isAppBlocksDevTunnelUnsubmittedSpendEnabled: vi.fn(async () => devFlags.on),
}));
vi.mock('~/server/services/blocks/dev-tunnel.service', async (importOriginal) => ({
  ...(await importOriginal<typeof DevTunnelService>()),
  getActiveDevTunnel: vi.fn(async () => activeTunnel.current),
}));
// The per-(subject, instance) limiter is the first step after the auth checks; refusing there
// ends the request with a status no auth check produces, so reaching it proves the caller passed.
vi.mock('~/server/services/block-token.service', () => ({
  BlockTokenService: { checkRateLimit, sign },
}));

const handler = (await import('~/pages/api/v1/block-tokens')).default as unknown as (
  req: NextApiRequest,
  res: NextApiResponse
) => Promise<void>;

const USER = { id: 4242, username: 'someone', bannedAt: null, isModerator: true };

const nonOauthKey = (apiKeyType: 'User' | 'System', tokenScope: bigint) => ({
  user: USER,
  apiKeyId: 11,
  apiKeyType,
  subject: { type: 'apiKey', id: 11 },
  tokenScope,
  buzzLimit: null,
});
const personalKey = (tokenScope: bigint) => nonOauthKey('User', tokenScope);
const oauthToken = (tokenScope: bigint) => ({
  user: USER,
  apiKeyId: 12,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'client-abc' },
  tokenScope,
  buzzLimit: null,
});

async function call({
  authorization,
  queryToken,
  requestBody = {
    blockInstanceId: 'inst_1',
    slotContext: { modelId: 1, slotId: 'model.sidebar_top' },
  },
}: { authorization?: string; queryToken?: string; requestBody?: Record<string, unknown> } = {}) {
  const req = {
    method: 'POST',
    url: queryToken ? `/api/v1/block-tokens?token=${queryToken}` : '/api/v1/block-tokens',
    headers: {
      origin: env.NEXTAUTH_URL as string,
      ...(authorization ? { authorization } : {}),
    },
    query: queryToken ? { token: queryToken } : {},
    cookies: {},
    body: requestBody,
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as NextApiRequest;
  let statusCode = 0;
  let body: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(value: unknown) {
      body = value;
      return res;
    },
    send(value: unknown) {
      body = value;
      return res;
    },
    setHeader: () => res,
    getHeader: () => undefined,
    end: () => res,
  } as unknown as NextApiResponse;
  await handler(req, res);
  return { status: statusCode, body };
}

beforeEach(() => {
  vi.clearAllMocks();
  activeTunnel.current = null;
  devFlags.on = false;
  pageFlags.on = false;
  hubSession.current = null;
  bearerSession.mockResolvedValue(null);
  checkRateLimit.mockResolvedValue(false);
  redisMock.redis.incrBy.mockResolvedValue(1);
});

const REFUSED = {
  error: 'This action requires a signed-in session or a full-access personal API key',
};

describe('POST /api/v1/block-tokens credential requirements', () => {
  it('serves a browser session', async () => {
    hubSession.current = { user: USER };
    const { status } = await call();
    expect(status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledWith(USER.id, 'inst_1', expect.anything());
  });

  it('serves an anonymous viewer', async () => {
    const { status } = await call();
    expect(status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledWith(null, 'inst_1', expect.anything());
  });

  it('serves a personal API key holding the full scope', async () => {
    bearerSession.mockResolvedValue(personalKey(TokenScope.Full));
    const { status } = await call({ authorization: 'Bearer personal-full' });
    expect(status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledWith(USER.id, 'inst_1', expect.anything());
  });

  it('refuses a personal API key with a reduced scope', async () => {
    bearerSession.mockResolvedValue(personalKey(TokenScope.Full & ~TokenScope.UserRead));
    const { status, body } = await call({ authorization: 'Bearer personal-reduced' });
    expect(status).toBe(403);
    expect(body).toEqual(REFUSED);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  it('refuses a System API key, even with the full scope', async () => {
    bearerSession.mockResolvedValue(nonOauthKey('System', TokenScope.Full));
    const { status, body } = await call({ authorization: 'Bearer system-full' });
    expect(status).toBe(403);
    expect(body).toEqual(REFUSED);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  it('refuses an OAuth access token, including one granted the full scope', async () => {
    for (const scope of [TokenScope.Full, TokenScope.UserRead]) {
      bearerSession.mockResolvedValue(oauthToken(scope));
      const { status, body } = await call({ authorization: 'Bearer oauth-access' });
      expect(status, `OAuth token with scope ${scope}`).toBe(403);
      expect(body).toEqual(REFUSED);
    }
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  it('refuses a token passed in the query string, even a full-scope personal key', async () => {
    bearerSession.mockResolvedValue(personalKey(TokenScope.Full));
    const { status, body } = await call({ queryToken: 'personal-full' });
    expect(status).toBe(403);
    expect(body).toEqual(REFUSED);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });
});

/**
 * The App Assistant / dev-tunnel PREVIEW mint, end to end through this handler: a caller's own
 * unsubmitted app (`ephemeral-<slug>`), whose active dev-tunnel session declared the manifest's
 * `page.buzzBudgetPerGen`, gets a token signed with THAT per-call budget. Before the fix the mint
 * signed the flat 1000 whatever the session said. 3210 is no constant of the rule (1000 / 5000).
 */
describe('POST /api/v1/block-tokens: the dev-tunnel preview mint signs the declared budget', () => {
  const SLUG = 'budget-app';
  const previewBody = {
    blockInstanceId: `page_ephemeral-${SLUG}`,
    slotContext: { entityType: 'none', slotId: 'app.page' },
  };

  beforeEach(() => {
    hubSession.current = { user: USER };
    checkRateLimit.mockResolvedValue(true);
    sign.mockResolvedValue({ token: 'signed-preview-token', expiresAt: 0 });
    devFlags.on = true;
    pageFlags.on = true;
    // No approved page, no owned row, no foreign row, no pending submission: brand-new.
    dbMock.dbWrite.appBlock.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.appBlock.findUnique.mockResolvedValue(null);
    dbMock.dbWrite.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.user.findUnique.mockResolvedValue({
      deletedAt: null,
      bannedAt: null,
      muted: false,
    });
  });

  const tunnel = (declaredBuzzBudget?: number) => ({
    sessionId: 'bki_preview',
    userId: USER.id,
    blockId: SLUG,
    grantedScopes: ['ai:write:budgeted', 'user:read:self'],
    ...(declaredBuzzBudget === undefined ? {} : { declaredBuzzBudget }),
  });

  it('a session declaring 3210 mints a token whose buzzBudget claim is 3210', async () => {
    activeTunnel.current = tunnel(3210);
    const { status, body } = await call({ requestBody: previewBody });
    expect(status).toBe(200);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign.mock.calls[0][0]).toMatchObject({
      appBlockId: `ephemeral-${SLUG}`,
      buzzBudget: 3210,
      dev: true,
    });
    expect(body).toMatchObject({ buzzBudget: 3210 });
  });

  it('control: a session declaring none mints the flat 1000', async () => {
    activeTunnel.current = tunnel();
    const { status } = await call({ requestBody: previewBody });
    expect(status).toBe(200);
    expect(sign.mock.calls[0][0]).toMatchObject({ buzzBudget: 1000 });
  });
});
