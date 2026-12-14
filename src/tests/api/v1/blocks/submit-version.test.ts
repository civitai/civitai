import {
  AppDeveloperTermsNotAcceptedError,
  appDeveloperTermsRefusalMessage,
} from '~/shared/constants/app-developer-terms.constants';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, it, expect, vi, beforeEach } from 'vitest';
import '~/__tests__/mocks/logging.mock';

// Minimal NextApiRequest/Response stand-in (avoids node-mocks-http), mirroring
// the moderator-endpoint test harness.
function createMocks({
  method = 'POST',
  headers = {},
  body = {},
}: {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}) {
  const req = {
    method,
    headers,
    body,
    socket: { remoteAddress: '203.0.113.7' },
  } as unknown as Record<string, unknown>;
  let statusCode = 200;
  let payload: unknown = undefined;
  const responseHeaders: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(b: unknown) {
      payload = b;
      return res;
    },
    setHeader(key: string, value: string) {
      responseHeaders[key] = value;
    },
    end() {
      return res;
    },
    _getStatusCode: () => statusCode,
    _getJSONData: () => payload,
    _getHeaders: () => responseHeaders,
  };
  return { req, res };
}

const {
  mockGetSession,
  mockIsAppBlocksEnabled,
  mockIsAppBlocksAuthorEnabled,
  mockSubmitVersion,
  mockIsFlipt,
  mockRedis,
  mockCacheRedis,
  mockMultiIncr,
  mockWithSysReadDeadline,
  sysDeadline,
} = vi.hoisted(() => {
  // `exec()` normally returns ['OK', <count>]. `malformedExec` simulates a Redis
  // hiccup / aborted MULTI where the result is null or short (F3 fail-closed).
  // `hangExec` (#28) simulates a SILENT half-open where `.exec()` never settles —
  // withSysReadDeadline must reject it within the deadline → fail closed (503).
  const mockMultiIncr = {
    value: 1,
    // When set, the count for the counter key the MULTI touched (per-subject buckets).
    valueForKey: null as ((key: string) => number) | null,
    malformedExec: null as unknown[] | null | false,
    hangExec: false,
  };
  const multiFactory = () => {
    let key = '';
    const chain = {
      set: vi.fn((k: string) => {
        key = k;
        return chain;
      }),
      incr: vi.fn().mockReturnThis(),
      exec: vi.fn().mockImplementation(async () => {
        if (mockMultiIncr.hangExec) return new Promise(() => {}); // never settles
        if (mockMultiIncr.malformedExec !== false) return mockMultiIncr.malformedExec;
        return [
          'OK',
          mockMultiIncr.valueForKey ? mockMultiIncr.valueForKey(key) : mockMultiIncr.value,
        ];
      }),
    };
    return chain;
  };
  // Faithful stand-in for the real withSysReadDeadline (sys-read-deadline.ts): race
  // the wrapped promise against a rejecting timer; `<= 0` disables (no-op). A tiny
  // default ms keeps the never-settles tests fast without fake timers.
  const sysDeadline = { ms: 50 };
  const mockWithSysReadDeadline = <T>(p: Promise<T>, ms = sysDeadline.ms): Promise<T> => {
    if (!ms || ms <= 0) return p;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`sysRedis read timed out after ${ms}ms`)), ms);
    });
    return Promise.race([p, deadline]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };
  return {
    mockGetSession: vi.fn(),
    mockIsAppBlocksEnabled: vi.fn(),
    mockIsAppBlocksAuthorEnabled: vi.fn(),
    mockSubmitVersion: vi.fn(),
    mockIsFlipt: vi.fn(),
    mockRedis: { multi: vi.fn(multiFactory), ttl: vi.fn().mockResolvedValue(60) },
    // The cache cluster, for the API-key client signals the route runs after its key lookup.
    mockCacheRedis: { get: vi.fn().mockResolvedValue(null), multi: vi.fn() },
    mockMultiIncr,
    mockWithSysReadDeadline,
    sysDeadline,
  };
});

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/auth/bearer-token', () => ({
  getSessionFromBearerToken: mockGetSession,
}));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksAuthorEnabled: mockIsAppBlocksAuthorEnabled,
}));
// 🔴 Spread the REAL package for the key constants rather than re-typing them. The
// hand-typed SUBMIT_RATE_LIMIT here read 'blocks:submit-rate-limit' while production uses
// 'system:blocks:submit-rate-limit', so the rate-limit path was exercised against a key
// Redis never sees. Client and control surface stay overridden.
vi.mock('~/server/redis/client', async () => ({
  ...(await import('@civitai/redis/client')),
  sysRedis: mockRedis,
  redis: mockCacheRedis,
  withSysReadDeadline: mockWithSysReadDeadline,
}));
// The route dynamically imports env + the service; mock both so the heavy
// dependency tree never loads in the unit test.
vi.mock('~/env/server', () => ({
  env: {
    BUNDLE_S3_ENDPOINT: 'https://s3.example',
    BUNDLE_S3_BUCKET: 'bundles',
    // A fixture threshold for the API-key client signal the route runs (off while unset).
    API_KEY_REJECTED_CLIENT_THRESHOLD: 7,
  },
}));
vi.mock('~/server/services/blocks/publish-request.service', () => ({
  submitVersion: mockSubmitVersion,
}));
// The GitHub Actions OIDC verifier module is loaded by the route only when a token is sent; its
// flag read and segment context are the two seams it needs here.
const { mockFliptVariant } = vi.hoisted(() => ({
  mockFliptVariant: vi.fn(),
}));
vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: {
    APP_BLOCKS_OIDC_VERIFIED_SUBMIT: 'app-blocks-oidc-verified-submit',
    BEARER_SCOPE_TIGHTEN: 'bearer-scope-tighten',
  },
  isFlipt: mockIsFlipt,
  getFliptVariant: mockFliptVariant,
}));
vi.mock('~/server/services/feature-flags.service', () => ({
  buildFliptContext: () => ({}),
}));
// The schema module is real (we want its actual validation), but it pulls only
// zod — safe to load.

import handler from '~/pages/api/v1/blocks/submit-version';
import { GithubActionsOidcRefusal } from '~/server/services/blocks/github-actions-oidc-refusal';
import {
  ACTIONS_SUBMIT_KEY_SCOPE_REFUSED,
  AppBlocksAuthorCredentialRefusal,
  APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED,
} from '~/server/auth/full-user-credential';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// The `civitai login` token, as `getSessionFromBearerToken` resolves it: an `Access` key issued
// to the first-party `civitai-cli` OAuth client (subject = { type: 'oauth', id: clientId }),
// carrying AppBlocksSubmit. The only bearer credential this route accepts.
const CLI_TOKEN = {
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'civitai-cli' },
  tokenScope: TokenScope.UserRead | TokenScope.AppBlocksSubmit,
};
const MOD_SESSION = { user: { id: 7, isModerator: true }, apiKeyId: 42, ...CLI_TOKEN };
const NONMOD_SESSION = { user: { id: 8, isModerator: false }, apiKeyId: 43, ...CLI_TOKEN };
// A personal-access (user-type) key: `getSessionFromBearerToken` sets
// subject = { type: 'apiKey' } when the ApiKey row has clientId == null. Refused here at any scope.
const MOD_PERSONAL_KEY_SESSION = {
  user: { id: 7, isModerator: true },
  apiKeyId: 52,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 52 },
  tokenScope: TokenScope.Full,
};
const PERSONAL_KEY_REFUSAL = APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED;
const OTHER_CREDENTIAL_REFUSAL =
  'App Blocks author actions need a signed-in session or a `civitai login` token. Run `civitai login` (or use the website) and try again.';
// Another OAuth client's token WITHOUT the AppBlocksSubmit scope.
const OAUTH_MOD_NO_SCOPE_SESSION = {
  user: { id: 7, isModerator: true },
  apiKeyId: 99,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'client_abc' },
  tokenScope: TokenScope.UserRead | TokenScope.ModelsRead, // no AppBlocksSubmit
};
// The civitai-cli token + a moderator user (the accepted path).
const OAUTH_MOD_SCOPED_SESSION = { ...MOD_SESSION, apiKeyId: 99 };
// The civitai-cli token but a NON-moderator user: the author gate must still reject.
const OAUTH_NONMOD_SCOPED_SESSION = { ...NONMOD_SESSION, apiKeyId: 100 };
const goodBody = { bundleBase64: Buffer.from('zipbytes').toString('base64') };

beforeEach(() => {
  vi.clearAllMocks();
  mockMultiIncr.value = 1;
  mockMultiIncr.valueForKey = null;
  mockMultiIncr.malformedExec = false;
  mockMultiIncr.hangExec = false;
  sysDeadline.ms = 50;
  mockRedis.ttl.mockResolvedValue(60);
  mockIsAppBlocksEnabled.mockResolvedValue(true);
  // Author gate mirrors the mod floor by default; the widening test overrides it.
  mockIsAppBlocksAuthorEnabled.mockImplementation(async (opts) => !!opts?.user?.isModerator);
  mockSubmitVersion.mockResolvedValue({
    publishRequestId: 'pubreq_abc',
    slug: 'my-block',
    version: '1.2.3',
    bundleSha256: 'deadbeef',
    fileSummary: {},
    manifestDiffSummary: {},
  });
});

describe('POST /api/v1/blocks/submit-version (token auth)', () => {
  // The route resolves the key itself, so it runs the API-key client signals
  // (src/server/auth/api-key-client-signals.ts) after that lookup.
  it('runs the API-key client signals for the personal key it resolved', async () => {
    mockCacheRedis.get.mockClear();
    mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
    const { req, res } = createMocks({
      headers: {
        authorization: 'Bearer good-key',
        'cf-connecting-ip': '203.0.113.21',
        'cf-ray': 'test-ray',
      },
      body: goodBody,
    });
    await handler(req as never, res as never);
    await vi.waitFor(() =>
      expect(mockCacheRedis.get).toHaveBeenCalledWith(
        expect.stringMatching(/^caches:privileged-route-rejections:\d+:203\.0\.113\.21$/)
      )
    );
  });

  it('405 for non-POST', async () => {
    const { req, res } = createMocks({ method: 'GET' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(405);
  });

  it('401 when Authorization header is missing', async () => {
    const { req, res } = createMocks({ body: goodBody });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(401);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('401 when the bearer token does not resolve to a session (invalid key)', async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer bad-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(401);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('403 when the resolved user is NOT an app author (non-mod, no cohort grant)', async () => {
    // Default author mock = mod floor only → a random non-mod is denied on the
    // authz line (developer soft-launch: authoring stays gated).
    mockGetSession.mockResolvedValueOnce(NONMOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('accepts an author-capable NON-MOD (cohort widening): passes the authz line', async () => {
    // A curated non-mod author granted the `app-blocks-author` capability is NOT
    // rejected on the authz line — the submit proceeds through the flag +
    // rate-limit gates to the real service.
    mockGetSession.mockResolvedValueOnce(NONMOD_SESSION);
    mockIsAppBlocksAuthorEnabled.mockResolvedValueOnce(true);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    // Not a moderator: the service's owner gate applies to them.
    expect(mockSubmitVersion.mock.calls[0][0].submitterIsModerator).toBe(false);
  });

  it('403 when the resolved user is banned even if isModerator', async () => {
    mockGetSession.mockResolvedValueOnce({
      user: { id: 9, isModerator: true, bannedAt: new Date() },
      apiKeyId: 44,
      ...CLI_TOKEN,
    });
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it("403 when the token is another OAuth client's WITHOUT the AppBlocksSubmit scope, even if the user is a mod", async () => {
    mockGetSession.mockResolvedValueOnce(OAUTH_MOD_NO_SCOPE_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer oauth-client-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(OTHER_CREDENTIAL_REFUSAL);
    // Must reject BEFORE the heavy publish path runs.
    expect(mockSubmitVersion).not.toHaveBeenCalled();
    // Must reject BEFORE the flag check / rate-limit round-trip (no leak).
    expect(mockIsAppBlocksEnabled).not.toHaveBeenCalled();
    expect(mockRedis.multi).not.toHaveBeenCalled();
  });

  it('accepts an OAuth-client-issued key WITH the AppBlocksSubmit scope + mod (the civitai-cli path)', async () => {
    mockGetSession.mockResolvedValueOnce(OAUTH_MOD_SCOPED_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer oauth-cli-token' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    // Attribution is the resolved user, not the client.
    expect(mockSubmitVersion.mock.calls[0][0].submittedByUserId).toBe(7);
    // A scoped token carries no moderator authority: the service's owner gate applies.
    expect(mockSubmitVersion.mock.calls[0][0].submitterIsModerator).toBe(false);
  });

  // Personal API keys can't submit apps: any scope, Full included, is refused 403 with a message
  // pointing at `civitai login`, before the author gate, the flag, the rate limiter or the service.
  it.each([
    ['Full', TokenScope.Full],
    ['Full plus AppBlocksSubmit', TokenScope.Full | TokenScope.AppBlocksSubmit],
    ['UserRead plus AppBlocksSubmit', TokenScope.UserRead | TokenScope.AppBlocksSubmit],
    ['AIServicesWrite', TokenScope.AIServicesWrite],
  ])("403s a moderator's personal API key holding %s", async (_, tokenScope) => {
    mockGetSession.mockResolvedValueOnce({ ...MOD_PERSONAL_KEY_SESSION, tokenScope });
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer personal-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(PERSONAL_KEY_REFUSAL);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
    expect(mockIsAppBlocksAuthorEnabled).not.toHaveBeenCalled();
    expect(mockIsAppBlocksEnabled).not.toHaveBeenCalled();
    expect(mockRedis.multi).not.toHaveBeenCalled();
  });

  it('403s an author-cohort non-moderator on a Full personal key', async () => {
    mockGetSession.mockResolvedValueOnce({
      ...MOD_PERSONAL_KEY_SESSION,
      user: { id: 8, isModerator: false },
    });
    mockIsAppBlocksAuthorEnabled.mockResolvedValue(true);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer personal-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(PERSONAL_KEY_REFUSAL);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it("403s another OAuth client's token even when it carries AppBlocksSubmit", async () => {
    mockGetSession.mockResolvedValueOnce({
      ...OAUTH_MOD_SCOPED_SESSION,
      subject: { type: 'oauth', id: 'some-other-app' },
    });
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer oauth-token' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(OTHER_CREDENTIAL_REFUSAL);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('403 for an OAuth key WITH the AppBlocksSubmit scope but a NON-moderator user (mod gate still holds)', async () => {
    mockGetSession.mockResolvedValueOnce(OAUTH_NONMOD_SCOPED_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer oauth-cli-token' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    // Rejected by the mod gate (not the scope gate) — scope alone is insufficient.
    expect((res._getJSONData() as { message: string }).message).toContain('Civitai team');
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('503 when the App Blocks flag is OFF for the user', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockIsAppBlocksEnabled.mockResolvedValueOnce(false);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('429 when the per-key rate limit is exceeded', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.value = 11; // > RATE_LIMIT.max (10)
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getHeaders()['Retry-After']).toBeDefined();
    // The fields this route always sent, plus the house envelope and the product meta: the
    // window's count (this refused submit included) against its 10 a minute.
    expect(res._getJSONData()).toEqual({
      retryAfterSeconds: 60,
      limit: 10,
      windowSeconds: 60,
      error: 'Rate limit exceeded',
      message: 'Rate limit exceeded',
      code: 'TOO_MANY_REQUESTS',
      rateLimit: {
        retryAfterSeconds: 60,
        retryAt: expect.any(String),
        id: 'apps.version-submits',
        kind: 'product',
        limit: 10,
        used: 11,
        remaining: 0,
        windowSeconds: 60,
        resetAt: expect.any(String),
      },
    });
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('F2: 429 when the per-USER limit is spent, even on a fresh key (no widening by minting keys)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    // The user's bucket is over the limit; this API key's own bucket is fresh.
    mockMultiIncr.valueForKey = (key) =>
      key === `system:blocks:submit-rate-limit:user:${MOD_SESSION.user.id}` ? 11 : 1;
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(429);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('F2: the per-KEY limit still applies alongside the per-user one', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.valueForKey = (key) =>
      key === `system:blocks:submit-rate-limit:key:${MOD_SESSION.apiKeyId}` ? 11 : 1;
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(429);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('F3: 503 (fail closed, NOT bypass) when exec() returns null (malformed limiter)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.malformedExec = null;
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    // The whole point: a malformed counter must NOT silently pass through to the
    // heavy publish path (the NaN > max fail-open bug).
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('F3: 503 (fail closed) when exec() returns a short array (missing INCR slot)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.malformedExec = ['OK']; // INCR reply absent → Number(undefined) = NaN
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('#28: 503 (fail closed) when the rate-limit exec() HANGS (silent half-open never settles) — deadline-bounded, no park', async () => {
    // The #28 root cause: this route's raw sysRedis MULTI runs on the critical path
    // with NO try/catch. On a silent half-open the written command parks the handler
    // (no throw). withSysReadDeadline races the never-settling exec() → rejects → the
    // new try/catch fails closed (503) instead of hanging ~11min to TCP keepalive.
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.hangExec = true;
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never); // must RESOLVE (not hang)
    expect(res._getStatusCode()).toBe(503);
    // A hung limiter must never silently bypass the heavy publish path.
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('#28: 429 path does not park when the retry-after sysRedis.ttl HANGS — falls back to the window', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.value = 11; // > RATE_LIMIT.max (10)
    mockRedis.ttl.mockReturnValueOnce(new Promise(() => {})); // never settles
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never); // must RESOLVE
    expect(res._getStatusCode()).toBe(429);
    // Fallback Retry-After = RATE_LIMIT.windowSeconds (60).
    expect(res._getHeaders()['Retry-After']).toBe('60');
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('400 when the body fails the bundle schema', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: { bundleBase64: '' }, // min(1) fails
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('valid key + mod + flag-on → calls submitVersion and returns the CLI contract', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    // Reuses the shared service UNCHANGED (asserts it's called, not reimplemented).
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    const callArg = mockSubmitVersion.mock.calls[0][0];
    expect(callArg.submittedByUserId).toBe(7);
    // The CLI token carries no moderator authority (`withModeratorRightsFor`).
    expect(callArg.submitterIsModerator).toBe(false);
    expect(Buffer.isBuffer(callArg.bundleBuffer)).toBe(true);
    // Stable CLI response contract.
    expect(res._getJSONData()).toEqual({
      publishRequestId: 'pubreq_abc',
      slug: 'my-block',
      version: '1.2.3',
      status: 'pending',
      listing: null,
      storageMigrationWarnings: [],
      advisories: [],
    });
  });

  it('🔴 the CLI contract carries the listing readiness, so `civitai app submit` can say what approval waits on', async () => {
    const listing = {
      approvalBlocked: true,
      missing: ['icon', 'cover'],
      nextStep:
        "Add an icon and a cover on your listing's Media tab before a moderator can approve it.",
      problems: [
        {
          code: 'missing-icon',
          label: 'Missing icon (required before publishing)',
          severity: 'blocking',
        },
        {
          code: 'no-screenshots',
          label: 'No screenshots (recommended, optional)',
          severity: 'advisory',
        },
      ],
    };
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockResolvedValueOnce({
      publishRequestId: 'pubreq_abc',
      slug: 'my-block',
      version: '1.2.3',
      bundleSha256: 'deadbeef',
      fileSummary: {},
      manifestDiffSummary: {},
      listing,
    });
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      publishRequestId: 'pubreq_abc',
      slug: 'my-block',
      version: '1.2.3',
      status: 'pending',
      listing,
      storageMigrationWarnings: [],
      advisories: [],
    });
  });

  it('the CLI contract carries the submit’s advisories (warn, never block): `civitai app submit` prints advisories[].message', async () => {
    const advisories = [
      {
        code: 'default-theme',
        message:
          "This app uses Civitai's default theme. A distinct accent helps it stand out in the store: https://developer.civitai.com/apps/guide/theming#give-your-app-its-own-look",
        docsUrl: 'https://developer.civitai.com/apps/guide/theming#give-your-app-its-own-look',
      },
    ];
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockResolvedValueOnce({
      publishRequestId: 'pubreq_abc',
      slug: 'my-block',
      version: '1.2.3',
      bundleSha256: 'deadbeef',
      fileSummary: {},
      manifestDiffSummary: {},
      listing: null,
      advisories,
    });
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      publishRequestId: 'pubreq_abc',
      slug: 'my-block',
      version: '1.2.3',
      status: 'pending',
      listing: null,
      storageMigrationWarnings: [],
      advisories,
    });
  });

  it('403s an App Developer Terms refusal, with the terms URL and where to accept on the web', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockRejectedValueOnce(
      new AppDeveloperTermsNotAcceptedError(appDeveloperTermsRefusalMessage('https://civitai.com'))
    );
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    const { message } = res._getJSONData() as { message: string };
    expect(message).toContain('https://civitai.com/content/app-developer-terms');
    expect(message).toContain('https://civitai.com/apps/submit');
  });

  it('surfaces a service-thrown error as 400', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockRejectedValueOnce(new Error('bundle exceeds 50 MiB'));
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect((res._getJSONData() as { message: string }).message).toContain('50 MiB');
  });

  it('a deep manifest-validation refusal returns 400 with every validator error', async () => {
    const { ManifestValidationRefusal } = await import(
      '~/server/services/blocks/manifest-submit-validation'
    );
    const errors = ['iframe.sandbox must be a non-empty string', 'contentRating must be one of g'];
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockRejectedValueOnce(new ManifestValidationRefusal(errors));
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect((res._getJSONData() as { manifestErrors: string[] }).manifestErrors).toEqual(errors);
  });

  it('🔴 a permission-hook refusal also returns the structured storageHookErrors', async () => {
    const { StorageHookRefusal } = await import('~/server/services/apps/storage-hooks');
    const problems = [
      {
        collection: 'cards',
        kind: 'write' as const,
        file: 'hooks/cards.js',
        reason: 'sha_mismatch' as const,
        expected: 'a'.repeat(64),
        actual: 'b'.repeat(64),
      },
    ];
    const refusal = new StorageHookRefusal(problems);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockRejectedValueOnce(refusal);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({ message: refusal.message, storageHookErrors: problems });
  });

  it('🔴 a stored-manifest extension refusal returns the structured storageExtendsErrors', async () => {
    const { StorageExtendsRefusal } = await import('~/server/services/apps/storage-extends');
    const problems = [{ collection: 'notes', reason: 'extends_not_exportable' as const }];
    const refusal = new StorageExtendsRefusal(problems, ['notes is not exportable']);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockRejectedValueOnce(refusal);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({
      message: 'storage extends: notes is not exportable',
      storageExtendsErrors: [{ collection: 'notes', reason: 'extends_not_exportable' }],
    });
  });

  it('🔴 an extension the manifest validator refused returns storageExtendsErrors beside manifestErrors', async () => {
    const { ManifestValidationRefusal } = await import(
      '~/server/services/blocks/manifest-submit-validation'
    );
    const refusal = new ManifestValidationRefusal(
      ['storage.collections.notes.extends is not available yet'],
      [{ collection: 'notes', reason: 'extends_not_available' }]
    );
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockRejectedValueOnce(refusal);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({
      message: 'Invalid manifest: storage.collections.notes.extends is not available yet',
      manifestErrors: ['storage.collections.notes.extends is not available yet'],
      storageExtendsErrors: [{ collection: 'notes', reason: 'extends_not_available' }],
    });
  });

  it('🔴 a module-graph refusal returns 400 with the structured moduleGraphErrors', async () => {
    const { ModuleGraphRefusal } = await import('~/server/services/blocks/bundle-module-graph');
    const problems = [
      {
        kind: 'non-js-extension' as const,
        importer: 'main.js',
        specifier: './x.ts',
        resolved: 'x.ts',
      },
    ];
    const refusal = new ModuleGraphRefusal(problems);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockRejectedValueOnce(refusal);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({
      message:
        'This bundle\'s JavaScript would not load in the browser: main.js imports "./x.ts" (x.ts), but the app server sends only .js and .mjs files as JavaScript, so the browser will not run it. Ship browser-ready .js or .mjs files, or have the platform build them: add a package.json with a build script, a committed lockfile, and output in dist/, build/ or the manifest\'s outputDir (the platform builds every bundle that has a package.json).',
      moduleGraphErrors: problems,
    });
  });

  // ---------------------------------------------------------------------------
  // #4059 build provenance. 🔴 THIS is the route the `civitai` CLI posts to —
  // the session route beside it is the mod-browser front door. Wiring only that
  // one would leave the CLI's provenance silently stripped, which is exactly the
  // inert-feature shape #4059 exists to close. Both routes are wired; both are
  // pinned.
  // ---------------------------------------------------------------------------
  const SHA = '4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3';

  it('passes sourceCommit + sourceDirty through to the service verbatim', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, sourceCommit: SHA, sourceDirty: true },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    const callArg = mockSubmitVersion.mock.calls[0][0];
    expect(callArg.sourceCommit).toBe('4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3');
    expect(callArg.sourceDirty).toBe(true);
  });

  it('passes sdkFloorOverride through to the service verbatim', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const sdkFloorOverride = [{ package: '@civitai/sdk', installed: '0.29.4', minimum: '0.40.1' }];
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, sdkFloorOverride },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].sdkFloorOverride).toEqual([
      { package: '@civitai/sdk', installed: '0.29.4', minimum: '0.40.1' },
    ]);
  });

  // Release notes: the CLI's optional `changelog` reaches the service, which screens and stores it.
  it("passes the developer's changelog through to the service; absent stays absent", async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, changelog: 'Fixes the upload crash.' },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].changelog).toBe('Fixes the upload crash.');

    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const second = createMocks({ headers: { authorization: 'Bearer good-key' }, body: goodBody });
    await handler(second.req as never, second.res as never);
    expect(second.res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[1][0].changelog).toBeUndefined();
  });

  // A `--changelog-file` saved as UTF-16 sends NULs, which a Postgres text column refuses (a 500).
  it('strips NUL characters from the changelog before it reaches the service', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, changelog: 'N\u0000e\u0000w\u0000 \u0000UI' },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].changelog).toBe('New UI');
  });

  it('400s a changelog over 2000 characters with a message naming the field, and never submits', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, changelog: 'z'.repeat(2001) },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect((res._getJSONData() as { message: string }).message).toBe(
      'Invalid submit payload: changelog must be a string of at most 2000 characters'
    );
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('passes sourceDirty:false through as FALSE, not as absent', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, sourceCommit: SHA, sourceDirty: false },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].sourceDirty).toBe(false);
  });

  it('a submit with NO provenance still reaches the service with both undefined', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    const callArg = mockSubmitVersion.mock.calls[0][0];
    expect(callArg.sourceCommit).toBeUndefined();
    expect(callArg.sourceDirty).toBeUndefined();
  });

  // 🔴 JSON `null` = UNKNOWN, and it MUST NOT 400. Asserted at the ROUTE and not
  // only at the schema: the schema test exercises one surface, and "verified in
  // isolation" is how a seam defect survives. This is the surface an actual CLI
  // hits, and a 400 here rejects the WHOLE SUBMIT over an advisory field.
  it('JSON null on both provenance fields is a 200 (UNKNOWN), reaching the service as undefined', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, sourceCommit: null, sourceDirty: null },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion).toHaveBeenCalledOnce();
    const callArg = mockSubmitVersion.mock.calls[0][0];
    // undefined, NOT null — undefined is what makes Prisma omit the column.
    expect(callArg.sourceCommit).toBeUndefined();
    expect(callArg.sourceDirty).toBeUndefined();
    expect(callArg.sourceCommit).not.toBeNull();
    expect(callArg.sourceDirty).not.toBeNull();
  });

  it('JSON null on ONE field does not take a valid SIBLING down with it', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, sourceCommit: SHA, sourceDirty: null },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    const callArg = mockSubmitVersion.mock.calls[0][0];
    expect(callArg.sourceCommit).toBe('4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3');
    expect(callArg.sourceDirty).toBeUndefined();
  });

  it('400s a malformed sourceCommit with a message NAMING the field, and never submits', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: { ...goodBody, sourceCommit: 'not-a-sha' },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    const msg = (res._getJSONData() as { message: string }).message;
    expect(msg).toContain('sourceCommit');
    expect(msg).not.toBe('Invalid bundle payload');
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('BUNDLE rejections keep the exact legacy message (unchanged by #4059)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: { bundleBase64: '' },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({ message: 'Invalid bundle payload' });
  });

  // ---------------------------------------------------------------------------
  // GitHub Actions OIDC token (flag app-blocks-oidc-verified-submit)
  // ---------------------------------------------------------------------------
  const OIDC_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJyZXBvIjoicm91dGUtdGVzdCJ9.c2lnLXJvdXRlLTkwMTI';

  it('flag OFF: a sent token is dropped at the route, so the service verifies and writes nothing', async () => {
    mockIsFlipt.mockResolvedValue(false);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, githubOidcToken: OIDC_TOKEN },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockIsFlipt.mock.calls[0][0]).toBe('app-blocks-oidc-verified-submit');
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    expect(mockSubmitVersion.mock.calls[0][0].githubOidcToken).toBeUndefined();
    expect(res._getJSONData()).not.toHaveProperty('actionsRunSourceRecorded');
  });

  it('flag ON: the token reaches the service, and its recorded answer reaches the client', async () => {
    mockIsFlipt.mockResolvedValue(true);
    mockSubmitVersion.mockResolvedValueOnce({
      publishRequestId: 'pubreq_oidc',
      slug: 'my-block',
      version: '1.2.3',
      actionsRunSourceRecorded: true,
    });
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, githubOidcToken: OIDC_TOKEN },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].githubOidcToken).toBe(OIDC_TOKEN);
    expect(res._getJSONData()).toMatchObject({ actionsRunSourceRecorded: true });
  });

  it('a token refusal answers with its own status, code and reason, never the token', async () => {
    mockIsFlipt.mockResolvedValue(true);
    mockSubmitVersion.mockRejectedValueOnce(
      new GithubActionsOidcRefusal('repository-mismatch', 'expected acme/route-app', 409)
    );
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer good-key' },
      body: { ...goodBody, githubOidcToken: OIDC_TOKEN },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData()).toEqual({
      message: 'GitHub Actions OIDC token rejected: expected acme/route-app',
      code: 'github_oidc_token_rejected',
      reason: 'repository-mismatch',
    });
    expect(JSON.stringify(res._getJSONData())).not.toContain(OIDC_TOKEN);
  });

  // A personal API key with a GitHub Actions OIDC token: the credential rule's one exception,
  // decided by the service once the bundle names its app (`actionsSubmitCredential`).
  // The route checks a personal key's token's signature before the submit quota (only `fetch` of
  // GitHub's key set is replaced): these tokens are signed by a key served there.
  const JWKS_URL = 'https://token.actions.githubusercontent.com/.well-known/jwks';
  let actionsToken: string;
  let strangerToken: string;
  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const jwk = {
      ...(await exportJWK(pair.publicKey)),
      kid: 'route-key-3',
      alg: 'RS256',
      use: 'sig',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = input instanceof URL ? input.href : String(input);
        if (url !== JWKS_URL) throw new Error(`unexpected fetch: ${url}`);
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      })
    );
    const sign = (key: CryptoKey) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({ repository: 'route-co/route-app', jti: 'route-jti-1' })
        .setProtectedHeader({ alg: 'RS256', kid: 'route-key-3' })
        .setIssuer('https://token.actions.githubusercontent.com')
        .setAudience('civitai.com')
        .setIssuedAt(now - 10)
        .setExpirationTime(now + 290)
        .sign(key);
    };
    actionsToken = await sign(pair.privateKey);
    strangerToken = await sign((await generateKeyPair('RS256')).privateKey);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('personal key + token, flag ON: passed to the service as actionsSubmitCredential, without moderator rights', async () => {
    mockIsFlipt.mockResolvedValue(true);
    mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer personal-key' },
      body: { ...goodBody, githubOidcToken: actionsToken },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    const params = mockSubmitVersion.mock.calls[0][0];
    expect(params.actionsSubmitCredential).toBe(MOD_PERSONAL_KEY_SESSION);
    expect(params.githubOidcToken).toBe(actionsToken);
    // A moderator's key from GitHub Actions ships only the app its linked repository names.
    expect(params.submitterIsModerator).toBe(false);
    // The verified-submit flag is read once for the request.
    expect(
      mockIsFlipt.mock.calls.filter(([flag]) => flag === 'app-blocks-oidc-verified-submit')
    ).toHaveLength(1);
  });

  it('the civitai login token + a token: the flag is read once too', async () => {
    mockIsFlipt.mockResolvedValue(true);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer cli-token' },
      body: { ...goodBody, githubOidcToken: OIDC_TOKEN },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].githubOidcToken).toBe(OIDC_TOKEN);
    expect(
      mockIsFlipt.mock.calls.filter(([flag]) => flag === 'app-blocks-oidc-verified-submit')
    ).toHaveLength(1);
  });

  it('a personal key too narrow to submit apps: refused 403 before the quota, even with a valid token', async () => {
    mockIsFlipt.mockResolvedValue(true);
    mockGetSession.mockResolvedValueOnce({
      ...MOD_PERSONAL_KEY_SESSION,
      tokenScope: TokenScope.UserRead,
    });
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer personal-key' },
      body: { ...goodBody, githubOidcToken: actionsToken },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toEqual({ message: ACTIONS_SUBMIT_KEY_SCOPE_REFUSED });
    expect(mockRedis.multi).not.toHaveBeenCalled();
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('a personal key with AppBlocksSubmit (not Full) and a valid token reaches the service', async () => {
    mockIsFlipt.mockResolvedValue(true);
    const narrowSubmitKey = {
      ...MOD_PERSONAL_KEY_SESSION,
      tokenScope: TokenScope.UserRead | TokenScope.AppBlocksSubmit,
    };
    mockGetSession.mockResolvedValueOnce(narrowSubmitKey);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer personal-key' },
      body: { ...goodBody, githubOidcToken: actionsToken },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].actionsSubmitCredential).toBe(narrowSubmitKey);
  });

  it.each([
    ['malformed', () => 'not-a-jwt', 'malformed'],
    ['signed by a key GitHub does not publish', () => strangerToken, 'signature'],
  ])(
    'a personal key whose token is %s: refused before the submit quota is spent',
    async (_, token, reason) => {
      mockIsFlipt.mockResolvedValue(true);
      mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
      const { req, res } = createMocks({
        headers: { authorization: 'Bearer personal-key' },
        body: { ...goodBody, githubOidcToken: token() },
      });
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData()).toMatchObject({ code: 'github_oidc_token_rejected', reason });
      expect(mockRedis.multi).not.toHaveBeenCalled();
      expect(mockSubmitVersion).not.toHaveBeenCalled();
    }
  );

  it('personal key + token, flag OFF: refused 403 at the gate, the service never runs', async () => {
    mockIsFlipt.mockResolvedValue(false);
    mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer personal-key' },
      body: { ...goodBody, githubOidcToken: OIDC_TOKEN },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(PERSONAL_KEY_REFUSAL);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('personal key, NO token: refused 403 at the gate without reading the flag', async () => {
    mockIsFlipt.mockResolvedValue(true);
    mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer personal-key' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
    expect(mockIsFlipt).not.toHaveBeenCalled();
  });

  it('the civitai login token + a token: never sent down the personal-key path', async () => {
    mockIsFlipt.mockResolvedValue(true);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer cli-token' },
      body: { ...goodBody, githubOidcToken: OIDC_TOKEN },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0]).not.toHaveProperty('actionsSubmitCredential');
  });

  it("the service's credential refusal (unlinked or another repository) answers 403 with its message", async () => {
    mockIsFlipt.mockResolvedValue(true);
    mockSubmitVersion.mockRejectedValueOnce(
      new AppBlocksAuthorCredentialRefusal('linked repository mismatch (route test)')
    );
    mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer personal-key' },
      body: { ...goodBody, githubOidcToken: actionsToken },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toEqual({ message: 'linked repository mismatch (route test)' });
  });
});

// The personal-key refusal is not the `bearer-scope-tighten` flag's: it holds in every variant, and
// the route no longer reads the flag at all.
describe('/api/v1/blocks/submit-version and bearer-scope-tighten', () => {
  beforeEach(() => {
    mockFliptVariant.mockReset();
  });

  it.each(['off', 'log', 'enforce'])(
    '%s: a Full personal key is refused without reading the flag',
    async (variant) => {
      mockFliptVariant.mockResolvedValue(variant);
      mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
      const { req, res } = createMocks({
        headers: { authorization: 'Bearer personal-key' },
        body: goodBody,
      });
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(403);
      expect(mockSubmitVersion).not.toHaveBeenCalled();
      expect(mockFliptVariant).not.toHaveBeenCalledWith('bearer-scope-tighten');
    }
  );

  it('enforce: the civitai-cli token passes', async () => {
    mockFliptVariant.mockResolvedValue('enforce');
    mockGetSession.mockResolvedValueOnce(OAUTH_MOD_SCOPED_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer cli-token' },
      body: goodBody,
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
  });
});

describe('POST /api/v1/blocks/submit-version — staff platform updates', () => {
  beforeEach(() => {
    // The bearer-scope-tighten block above leaves its variant set; this one runs with it off.
    mockFliptVariant.mockReset();
  });

  it('🔴 a bundle missing an unshipped update answers 409 platform_update_missing with the updates', async () => {
    const { PlatformUpdateMissingRefusal } = await import(
      '~/server/services/blocks/platform-update-bundle-check'
    );
    const missing = [
      {
        id: 'apu_1',
        reason: 'Fix the deprecated SDK call',
        by: 'mod-jane',
        paths: ['src/a.ts'],
        commitSha: 'c'.repeat(40),
        baseCommitSha: 'a'.repeat(40),
      },
    ];
    const refusal = new PlatformUpdateMissingRefusal(missing);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockSubmitVersion.mockRejectedValueOnce(refusal);
    const { req, res } = createMocks({ headers: { authorization: 'Bearer key' }, body: goodBody });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData()).toEqual({
      message: refusal.message,
      code: 'platform_update_missing',
      // The owner reads the official sender, never the staff member's username.
      details: { updates: [{ ...missing[0], by: 'CivitaiOfficial (App Assistant)' }] },
    });
  });

  it('passes the CLI’s allowUnmergedPlatformUpdate through to the service', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = createMocks({
      headers: { authorization: 'Bearer key' },
      body: { ...goodBody, allowUnmergedPlatformUpdate: true },
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].allowUnmergedPlatformUpdate).toBe(true);
  });
});
