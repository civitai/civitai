import { describe, it, expect, vi, beforeEach } from 'vitest';
import '~/__tests__/mocks/logging.mock';

/**
 * Handler-level coverage for POST /api/v1/blocks/withdraw — the token-auth,
 * SELF-SCOPED submission withdrawal that unblocks `civitai app withdraw`
 * (cli #29). It exposes the already-ownership-safe `withdrawRequest` service to
 * a bearer key, mirroring submissions.ts's auth posture.
 *
 * Asserts the security-sensitive invariants:
 *   - auth: missing/invalid key → 401; un-scoped OAuth → 403; scoped OAuth
 *     (AppBlocksSubmit) → allowed.
 *   - gate: non-mod → 403; banned → 403; flag off → 503 (dark).
 *   - body: malformed / missing publishRequestId → 400.
 *   - SELF-SCOPING (the crux): `withdrawRequest` is always called with the
 *     caller's `user.id`; a not-found AND a not-owned id both collapse to the
 *     SAME 404 (no ownership oracle).
 *   - non-pending row → 409 (the caller's own row, status disclosed to owner).
 *   - happy path → 200 { ok: true }; idempotent re-withdraw → 200.
 *   - rate-limit exceeded → 429; malformed limiter / redis incident → 503.
 *   - 405 for non-POST.
 */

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
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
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
  mockWithdrawRequest,
  mockSysRedis,
  mockMultiIncr,
  WithdrawRequestError,
} = vi.hoisted(() => {
  const mockMultiIncr = {
    value: 1,
    malformedExec: false as unknown[] | null | false,
    throwExec: false,
  };
  const multiFactory = () => ({
    set: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
    exec: vi.fn().mockImplementation(async () => {
      if (mockMultiIncr.throwExec) throw new Error('redis down');
      return mockMultiIncr.malformedExec !== false
        ? mockMultiIncr.malformedExec
        : ['OK', mockMultiIncr.value];
    }),
  });
  // A faithful stand-in for the service's typed error so the handler's
  // `err instanceof WithdrawRequestError` + `.code` switch is exercised against
  // the REAL discriminant (not a substring). Mirrors the service shape. Defined
  // inside vi.hoisted so it exists when the (hoisted) vi.mock factory runs.
  class WithdrawRequestError extends Error {
    code: 'NOT_FOUND' | 'NOT_OWNED' | 'NOT_PENDING';
    constructor(code: 'NOT_FOUND' | 'NOT_OWNED' | 'NOT_PENDING', message: string) {
      super(message);
      this.name = 'WithdrawRequestError';
      this.code = code;
    }
  }
  return {
    mockGetSession: vi.fn(),
    mockIsAppBlocksEnabled: vi.fn(),
    mockIsAppBlocksAuthorEnabled: vi.fn(),
    mockWithdrawRequest: vi.fn(),
    mockSysRedis: {
      multi: vi.fn(multiFactory),
      ttl: vi.fn().mockResolvedValue(60),
      expire: vi.fn().mockResolvedValue(1),
    },
    mockMultiIncr,
    WithdrawRequestError,
  };
});

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/auth/bearer-token', () => ({ getSessionFromBearerToken: mockGetSession }));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksAuthorEnabled: mockIsAppBlocksAuthorEnabled,
}));
vi.mock('~/server/services/blocks/publish-request.service', () => ({
  withdrawRequest: mockWithdrawRequest,
  WithdrawRequestError,
}));
vi.mock('~/server/redis/client', () => ({
  sysRedis: mockSysRedis,
  REDIS_SYS_KEYS: { BLOCKS: { WITHDRAW_RATE_LIMIT: 'system:blocks:withdraw-rate-limit' } },
}));

const { mockFliptVariant } = vi.hoisted(() => ({
  mockFliptVariant: vi.fn(),
}));
vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: { BEARER_SCOPE_TIGHTEN: 'bearer-scope-tighten' },
  getFliptVariant: mockFliptVariant,
}));

import handler from '~/pages/api/v1/blocks/withdraw';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const OWNER_ID = 7;
const PUBREQ = 'pubreq_01';

// The `civitai login` token, as `getSessionFromBearerToken` resolves it: an `Access` key issued to
// the first-party `civitai-cli` OAuth client, carrying AppBlocksSubmit. The only bearer credential
// this route accepts.
const CLI_TOKEN = {
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'civitai-cli' },
  tokenScope: TokenScope.UserRead | TokenScope.AppBlocksSubmit,
};
const MOD_SESSION = { user: { id: OWNER_ID, isModerator: true }, apiKeyId: 42, ...CLI_TOKEN };
const NONMOD_SESSION = { user: { id: 8, isModerator: false }, apiKeyId: 43, ...CLI_TOKEN };
// A personal-access (user-type) key: refused here at any scope, Full included.
const MOD_PERSONAL_KEY_SESSION = {
  user: { id: OWNER_ID, isModerator: true },
  apiKeyId: 52,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 52 },
  tokenScope: TokenScope.Full,
};
const PERSONAL_KEY_REFUSAL =
  "Personal API keys can't submit or manage apps or request App Blocks access. Run `civitai login` (or use the website) and try again.";
const OTHER_CREDENTIAL_REFUSAL =
  'App Blocks author actions need a signed-in session or a `civitai login` token. Run `civitai login` (or use the website) and try again.';
// An OAuth-client token WITHOUT the AppBlocksSubmit bit (TokenScope.Full excludes it).
const OAUTH_UNSCOPED_SESSION = {
  user: { id: OWNER_ID, isModerator: true },
  apiKeyId: 99,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'client_abc' },
  tokenScope: TokenScope.Full,
};
// An OAuth-client token that carries the dedicated AppBlocksSubmit bit (the
// first-party civitai-cli client).
const OAUTH_SCOPED_SESSION = {
  user: { id: OWNER_ID, isModerator: true },
  apiKeyId: 100,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'civitai-cli' },
  tokenScope: TokenScope.UserRead | TokenScope.AppBlocksSubmit,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockMultiIncr.value = 1;
  mockMultiIncr.malformedExec = false;
  mockMultiIncr.throwExec = false;
  mockSysRedis.ttl.mockResolvedValue(60);
  mockSysRedis.expire.mockResolvedValue(1);
  mockIsAppBlocksEnabled.mockResolvedValue(true);
  // Author capability defaults to the mod-floor (mirrors isAppBlocksAuthorEnabled
  // when the app-blocks-author Flipt flag is absent): mods pass, non-mods don't.
  mockIsAppBlocksAuthorEnabled.mockImplementation(
    async (opts?: { user?: { isModerator?: boolean } }) => !!opts?.user?.isModerator
  );
  mockWithdrawRequest.mockResolvedValue(undefined);
});

function authPost(body: unknown = { publishRequestId: PUBREQ }) {
  return createMocks({ headers: { authorization: 'Bearer cli-or-personal-token' }, body });
}

describe('POST /api/v1/blocks/withdraw', () => {
  it('405 for non-POST', async () => {
    const { req, res } = createMocks({ method: 'GET' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(405);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('401 when Authorization header is missing', async () => {
    const { req, res } = createMocks({ body: { publishRequestId: PUBREQ } });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(401);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('401 when the bearer key does not resolve to a session', async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(401);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('403 when the OAuth token lacks the AppBlocksSubmit scope', async () => {
    mockGetSession.mockResolvedValueOnce(OAUTH_UNSCOPED_SESSION);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(OTHER_CREDENTIAL_REFUSAL);
    // Rejected before flag / service — no leak.
    expect(mockIsAppBlocksEnabled).not.toHaveBeenCalled();
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('allows a scoped OAuth token (AppBlocksSubmit) — same token that submitted can withdraw', async () => {
    mockGetSession.mockResolvedValueOnce(OAUTH_SCOPED_SESSION);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockWithdrawRequest).toHaveBeenCalledWith({
      publishRequestId: PUBREQ,
      userId: OWNER_ID,
    });
  });

  // Personal API keys can't perform App Blocks author actions: any scope, Full included, is
  // refused 403 pointing at `civitai login`, before the flag, the author gate and the service.
  it.each([
    ['Full', TokenScope.Full],
    ['Full plus AppBlocksSubmit', TokenScope.Full | TokenScope.AppBlocksSubmit],
    ['UserRead plus AppBlocksSubmit', TokenScope.UserRead | TokenScope.AppBlocksSubmit],
  ])("403s a moderator's personal API key holding %s", async (_, tokenScope) => {
    mockGetSession.mockResolvedValueOnce({ ...MOD_PERSONAL_KEY_SESSION, tokenScope });
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(PERSONAL_KEY_REFUSAL);
    expect(mockIsAppBlocksEnabled).not.toHaveBeenCalled();
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  // The GitHub Actions exception unlocks SUBMIT only: a personal key that comes with a GitHub
  // Actions OIDC token is refused here exactly as without one.
  it('403s a personal API key sent with a GitHub Actions OIDC token (submit-only exception)', async () => {
    mockGetSession.mockResolvedValueOnce({
      ...MOD_PERSONAL_KEY_SESSION,
      tokenScope: TokenScope.Full,
    });
    const { req, res } = authPost({
      publishRequestId: PUBREQ,
      githubOidcToken: 'placeholder-github-oidc-token-for-withdraw',
    });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(PERSONAL_KEY_REFUSAL);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it("403s another OAuth client's token even when it carries AppBlocksSubmit", async () => {
    mockGetSession.mockResolvedValueOnce({
      ...OAUTH_SCOPED_SESSION,
      subject: { type: 'oauth', id: 'some-other-app' },
    });
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(OTHER_CREDENTIAL_REFUSAL);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('403 when the resolved user is NOT a moderator (and not a cohort author)', async () => {
    mockGetSession.mockResolvedValueOnce(NONMOD_SESSION);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('accepts an author-capable NON-MOD (cohort widening): passes the authz line to the service', async () => {
    mockGetSession.mockResolvedValueOnce(NONMOD_SESSION);
    mockIsAppBlocksAuthorEnabled.mockResolvedValueOnce(true);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).not.toBe(403);
    expect(mockWithdrawRequest).toHaveBeenCalledTimes(1);
  });

  it('403 when the mod is banned', async () => {
    mockGetSession.mockResolvedValueOnce({
      user: { id: OWNER_ID, isModerator: true, bannedAt: new Date() },
      apiKeyId: 44,
      ...CLI_TOKEN,
    });
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('503 (dark) when the App Blocks flag is OFF for the user', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockIsAppBlocksEnabled.mockResolvedValueOnce(false);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('400 when the body is missing publishRequestId', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authPost({});
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('400 when publishRequestId is an empty string', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authPost({ publishRequestId: '' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(400);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('SELF-SCOPING: withdrawRequest is ALWAYS called with the caller user.id', async () => {
    const USER_A = { ...MOD_SESSION, user: { id: 101, isModerator: true } };
    mockGetSession.mockResolvedValueOnce(USER_A);
    const { req, res } = authPost({ publishRequestId: 'pubreq_x' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockWithdrawRequest).toHaveBeenCalledWith({
      publishRequestId: 'pubreq_x',
      userId: 101,
    });
  });

  it('404 when the publish request does not exist (NOT_FOUND code, no ownership oracle)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockWithdrawRequest.mockRejectedValueOnce(
      new WithdrawRequestError('NOT_FOUND', 'publish request pubreq_01 not found')
    );
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(404);
    expect((res._getJSONData() as { message: string }).message).toBe('Publish request not found');
  });

  it('404 when the publish request is NOT_OWNED — identical body to NOT_FOUND (no oracle)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockWithdrawRequest.mockRejectedValueOnce(
      new WithdrawRequestError('NOT_OWNED', 'you can only withdraw your own publish requests')
    );
    const { req, res } = authPost();
    await handler(req as never, res as never);
    // SAME status AND SAME body as the NOT_FOUND case — a caller cannot tell
    // "exists but someone else's" from "doesn't exist". Mapped by CODE, not by
    // substring-matching the service message.
    expect(res._getStatusCode()).toBe(404);
    expect((res._getJSONData() as { message: string }).message).toBe('Publish request not found');
  });

  it('409 { message } when the request is not pending (NOT_PENDING code) — disclosed to owner', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockWithdrawRequest.mockRejectedValueOnce(
      new WithdrawRequestError('NOT_PENDING', 'cannot withdraw a request in status approved')
    );
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(409);
    // N3 fix: the endpoint ALWAYS returns `{ message }` on error (was `{ error }`).
    expect((res._getJSONData() as { message: string }).message).toBe(
      'cannot withdraw a request in status approved'
    );
    expect((res._getJSONData() as Record<string, unknown>).error).toBeUndefined();
  });

  it('200 { ok: true } on the happy path + no-store header', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ ok: true });
    expect(res._getHeaders()['Cache-Control']).toBe('no-store');
    expect(mockWithdrawRequest).toHaveBeenCalledWith({
      publishRequestId: PUBREQ,
      userId: OWNER_ID,
    });
  });

  it('200 { ok: true } on an idempotent re-withdraw (service is a no-op)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    // The service resolves (returns) for an already-withdrawn row.
    mockWithdrawRequest.mockResolvedValueOnce(undefined);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ ok: true });
  });

  it('500 on an unexpected service error', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockWithdrawRequest.mockRejectedValueOnce(new Error('db connection lost'));
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(500);
  });

  it('429 when the per-user rate limit is exceeded', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.value = 31; // > RATE_LIMIT.max (30)
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getHeaders()['Retry-After']).toBeDefined();
    // An abuse limit: the house meta names it and the wait, and carries no counts. The body
    // keeps only the envelope, the route's own top-level `retryAfterSeconds` and the meta:
    // the old top-level `limit` / `windowSeconds` are gone (`rateLimit` is what clients read).
    expect(res._getJSONData()).toMatchObject({
      message: 'Rate limit exceeded',
      code: 'TOO_MANY_REQUESTS',
      rateLimit: { retryAfterSeconds: 60, id: 'apps.listing-withdrawals', kind: 'abuse' },
    });
    expect(Object.keys((res._getJSONData() as { rateLimit: object }).rateLimit).sort()).toEqual([
      'id',
      'kind',
      'retryAfterSeconds',
      'retryAt',
    ]);
    expect(Object.keys(res._getJSONData() as object).sort()).toEqual([
      'code',
      'error',
      'message',
      'rateLimit',
      'retryAfterSeconds',
    ]);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('503 (fail closed) when the rate-limit exec() is malformed', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.malformedExec = null;
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('503 (fail closed) when the rate-limit exec() THROWS (redis incident)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.throwExec = true;
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    expect(mockWithdrawRequest).not.toHaveBeenCalled();
  });

  it('self-heals a TTL-less rate-limit key (re-arms expiry when ttl < 0)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.value = 2; // not first hit → self-heal branch runs
    mockSysRedis.ttl.mockResolvedValueOnce(-1); // key exists but lost its TTL
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSysRedis.expire).toHaveBeenCalledWith('system:blocks:withdraw-rate-limit:u:7', 60);
  });
});

// The personal-key refusal is not the `bearer-scope-tighten` flag's: it holds in every variant, and
// the route no longer reads the flag at all.
describe('/api/v1/blocks/withdraw and bearer-scope-tighten', () => {
  beforeEach(() => {
    mockFliptVariant.mockReset();
  });

  it.each(['off', 'log', 'enforce'])(
    '%s: a Full personal key is refused without reading the flag',
    async (variant) => {
      mockFliptVariant.mockResolvedValue(variant);
      mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
      const { req, res } = authPost();
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(403);
      expect(mockWithdrawRequest).not.toHaveBeenCalled();
      expect(mockFliptVariant).not.toHaveBeenCalledWith('bearer-scope-tighten');
    }
  );

  it('enforce: the civitai-cli token passes', async () => {
    mockFliptVariant.mockResolvedValue('enforce');
    mockGetSession.mockResolvedValueOnce(OAUTH_SCOPED_SESSION);
    const { req, res } = authPost();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
  });
});
