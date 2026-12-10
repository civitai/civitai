import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbWrite = dbMock.dbWrite;

/**
 * Handler-level coverage for POST /api/v1/block-tokens. The token-issuance
 * route had no direct tests before — the audit flagged the CSRF gate, IP
 * rate limit, scope allowlist, and settings ownership as uncovered.
 *
 * We mock the auth, registry, redis, and token-service modules so the handler
 * runs end-to-end in unit-test scope. The signing path itself is covered
 * by block-token.service.test.ts; the per-source resolution by
 * block-registry.resolve-instance.test.ts.
 */

const { mockRedis, mockSession, mockTokenService, mockBlockRegistry } = vi.hoisted(() => {
  const redis = {
    incrBy: vi.fn(async () => 1),
    expire: vi.fn(async () => true),
    ttl: vi.fn(async () => 60),
  };
  const session = { value: null as { user: { id: number; bannedAt: Date | null } } | null };
  const tokenService = {
    sign: vi.fn<(...args: any[]) => Promise<any>>(async () => ({
      token: 'jwt.signed.value',
      expiresAt: '2099-01-01T00:00:00Z',
      jti: 'j',
    })),
    checkRateLimit: vi.fn<(...args: any[]) => Promise<boolean>>(async () => true),
  };
  const blockRegistry = {
    resolveBlockInstance: vi.fn<(...args: any[]) => Promise<any>>(),
  };
  return {
    mockRedis: redis,
    mockSession: session,
    mockTokenService: tokenService,
    mockBlockRegistry: blockRegistry,
  };
});

vi.mock('~/env/server', () => ({
  env: {
    NEXTAUTH_URL: 'https://civitai.com',
    TRPC_ORIGINS: [],
    BLOCK_TOKEN_PRIVATE_KEY: 'fake-private',
    BLOCK_TOKEN_PUBLIC_KEY: 'fake-public',
  },
}));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (h: unknown) => h }));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () => mockSession.value),
}));
vi.mock('~/server/services/block-token.service', () => ({ BlockTokenService: mockTokenService }));
vi.mock('~/server/services/block-registry.service', () => ({
  BlockRegistry: mockBlockRegistry,
}));
vi.mock('~/server/redis/client', () => ({
  redis: mockRedis,
  REDIS_KEYS: { BLOCKS: { TOKEN_RATE_LIMIT: 'rl' } },
}));
vi.mock('~/server/utils/server-domain', () => ({
  getAllServerHosts: () => ['civitai.com', 'civitai.red', 'civitai.green'],
  // #2670 (color-domain maturity) added a getRequestDomainColor(req) call to the
  // mint. The test reqs carry no `host` header, so the real impl returns
  // undefined → SFW ceiling; mirror that here so the module mock stays complete.
  getRequestDomainColor: vi.fn(() => undefined),
  // NSFW-APP-RED-ONLY: the mint now reads the request host's RED capability to
  // pick the maturity ceiling and to refuse a mature app off .red. Mirror the
  // real isHostForColor(host, 'red') semantics for the test hosts.
  isHostForColor: (host: string, color: string) =>
    color === 'red' && (host === 'civitai.red' || host === 'www.civitai.red'),
  isMatureContentRating: (rating: unknown) =>
    typeof rating === 'string' && (rating.toLowerCase() === 'r' || rating.toLowerCase() === 'x'),
}));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: vi.fn(async () => true),
}));
// Mint gate is now the `appBlocks` feature flag evaluated for the (possibly
// null) session — NOT a hardcoded isModerator check. In prod the flag is
// `availability: ['mod']`, so getFeatureFlags returns appBlocks:true only for
// mods (and appBlocks:false for anon/non-mod). We mock the service so each test
// can choose what the flag evaluates to for its caller. Default models the prod
// 'mod' availability: mods get the flag, everyone else does not.
vi.mock('~/server/services/feature-flags.service', () => ({
  getFeatureFlags: vi.fn(({ user }: { user?: { isModerator?: boolean } }) => ({
    appBlocks: !!user?.isModerator,
    appBlocksModelSlots: !!user?.isModerator,
  })),
}));

function makeReq(opts: {
  method?: string;
  origin?: string;
  body?: unknown;
  headers?: Record<string, string>;
}): NextApiRequest {
  return {
    method: opts.method ?? 'POST',
    headers: {
      origin: opts.origin,
      ...opts.headers,
    },
    body: opts.body,
    socket: { remoteAddress: '127.0.0.1' },
    query: {},
  } as unknown as NextApiRequest;
}

function makeRes(): NextApiResponse & {
  _status: number;
  _body: unknown;
  _headers: Record<string, string>;
} {
  const res: NextApiResponse & {
    _status: number;
    _body: unknown;
    _headers: Record<string, string>;
  } = {
    _status: 0,
    _body: null,
    _headers: {},
    setHeader: vi.fn(function (this: typeof res, name: string, value: string) {
      this._headers[name.toLowerCase()] = value;
      return this;
    }),
    status: vi.fn(function (this: typeof res, n: number) {
      this._status = n;
      return this;
    }),
    json: vi.fn(function (this: typeof res, body: unknown) {
      this._body = body;
      return this;
    }),
    end: vi.fn(function (this: typeof res) {
      return this;
    }),
    send: vi.fn(function (this: typeof res, body: unknown) {
      this._body = body;
      return this;
    }),
  } as unknown as NextApiResponse & {
    _status: number;
    _body: unknown;
    _headers: Record<string, string>;
  };
  return res;
}

// What resolveBlockInstance returns for a successfully-resolved install.
const RESOLVED_INSTALL = {
  source: 'install' as const,
  modelId: 12345,
  slotId: 'model.sidebar_top',
  enabled: true,
  settings: {},
  installedByUserId: 42,
  appBlock: {
    id: 'ab_x',
    blockId: 'blk',
    appId: 'app',
    status: 'approved',
    // DEPLOY-GATE: a non-null timestamp = this app has successfully deployed its
    // origin, so the run-mint proceeds. (NULL would be blocked with 409 — the
    // dedicated deploy-gate suite covers that.)
    currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
    manifest: { scopes: ['models:read:self'] },
    approvedScopes: ['models:read:self'],
    app: { allowedScopes: 4n /* TokenScope.ModelsRead */ },
  },
};

// Every body needs modelId/slotId now — slotContext.{modelId,slotId} are the
// auth pin the resolver uses for synthetic ids and are now schema-required.
const validBody = (overrides: Record<string, unknown> = {}) => ({
  blockInstanceId: 'bki_x',
  slotContext: { modelId: 12345, slotId: 'model.sidebar_top', ...overrides },
});

describe('POST /api/v1/block-tokens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.value = null;
    // mockReset (not just clearAllMocks) so a leaked mockResolvedValueOnce
    // from a prior test (e.g. the 404-null case that 403s at the mod-gate
    // before consuming its once-value) doesn't bleed into the next test.
    mockBlockRegistry.resolveBlockInstance.mockReset();
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue(RESOLVED_INSTALL);
    mockDbWrite.user.findUnique.mockResolvedValue({
      deletedAt: null,
      bannedAt: null,
      muted: false,
    });
    // A6: default to "user has granted everything the app declares" so the
    // pre-A6 tests (which assert sign was called for the manifest scopes) keep
    // passing. The consent-specific tests below override this per-case.
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['models:read:self', 'buzz:read:self', 'ai:write:budgeted'],
      revokedAt: null,
    });
    mockRedis.incrBy.mockResolvedValue(1);
    mockTokenService.checkRateLimit.mockResolvedValue(true);
  });

  beforeEach(async () => {
    // Restore the default flag behaviour (models prod 'mod' availability) after
    // any test that overrode it with mockReturnValue. clearAllMocks resets call
    // history but keeps a sticky mockReturnValue, so re-establish it explicitly.
    const flagMod = await import('~/server/services/feature-flags.service');
    (flagMod.getFeatureFlags as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      ({ user }: { user?: { isModerator?: boolean } }) => ({
        appBlocks: !!user?.isModerator,
        appBlocksModelSlots: !!user?.isModerator,
      })
    );
  });

  it('B1: rejects cross-origin POST with 403 (no Origin header) instead of silent token-mint', async () => {
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const req = makeReq({ body: validBody() });
    const res = makeRes();
    await handler(req, res);
    expect(res._status).toBe(403);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
  });

  it('B1: rejects cross-origin POST from non-allowlisted origin', async () => {
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const req = makeReq({
      origin: 'https://civitai.com.attacker.tld',
      body: validBody(),
    });
    const res = makeRes();
    await handler(req, res);
    expect(res._status).toBe(403);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('H2: refused (403) when appBlocks is unavailable to the caller — the PER-USER gate is authoritative', async () => {
    // H2 fix: the route's App Blocks gate is now the per-user
    // `getFeatureFlags({ user }).appBlocks` check, NOT a global
    // `isAppBlocksEnabled()` pre-check (which 503'd everyone, incl. mods, because
    // the global eval can't match the `moderators` segment). A caller for whom
    // appBlocks is unavailable (here: anon / non-mod via the mock) is refused
    // with 403 before any resolve/sign — and the now-removed global pre-check is
    // not consulted.
    const flagMod = await import('~/server/services/feature-flags.service');
    (flagMod.getFeatureFlags as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      appBlocks: false,
      appBlocksModelSlots: false,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const req = makeReq({ origin: 'https://civitai.com', body: validBody() });
    const res = makeRes();
    await handler(req, res);
    expect(res._status).toBe(403);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
  });

  it('H2: a MODERATOR is granted the feature server-side (per-user gate ON) — mod canary works', async () => {
    // The crux of the H2 fix: with the mod-segmented flag, a moderator must be
    // able to mint server-side. getFeatureFlags resolves appBlocks:true for a
    // mod (the mock mirrors the live flag). The handler then proceeds past the
    // gate (it may still fail downstream on resolveBlockInstance, but it must
    // NOT 403/503 at the flag gate).
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const req = makeReq({ origin: 'https://civitai.com', body: validBody() });
    const res = makeRes();
    await handler(req, res);
    // Not refused at the flag gate (403 'not available' / 503 'not enabled').
    expect(res._status).not.toBe(503);
    if (res._status === 403) {
      expect((res._body as { error: string }).error).not.toMatch(/not available/i);
    }
    // The per-user gate let it through to the resolve step.
    expect(mockBlockRegistry.resolveBlockInstance).toHaveBeenCalled();
  });

  it('🔴 model slot: appBlocks alone is NOT enough — without appBlocksModelSlots the mint 403s before any install lookup', async () => {
    // `app-blocks-enabled` is to widen past the model-page slot's cohort, so the model branch
    // has its own flag. This caller passes every other gate (a moderator, so the master
    // `appBlocks` gate and the launch-slot belt both pass); only the model-slot flag is off.
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const flagMod = await import('~/server/services/feature-flags.service');
    (flagMod.getFeatureFlags as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      appBlocks: true,
      appBlocksModelSlots: false,
    }));
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect((res._body as { error: string }).error).toBe(
      'Model-page apps are not available to this account'
    );
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('H1: rejects cross-origin requests via exact-host match (no startsWith bypass)', async () => {
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const req = makeReq({ origin: 'https://civitai.com.attacker.tld', body: validBody() });
    const res = makeRes();
    await handler(req, res);
    expect(res._headers['access-control-allow-origin']).toBeUndefined();
  });

  it('H1: accepts the canonical civitai.com origin', async () => {
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const req = makeReq({ origin: 'https://civitai.com', body: validBody() });
    const res = makeRes();
    await handler(req, res);
    expect(res._headers['access-control-allow-origin']).toBe('https://civitai.com');
  });

  it('mint gate: non-moderator is rejected when appBlocks flag is mod-only (prod default)', async () => {
    // Prod default: appBlocks `availability: ['mod']`. A verified non-mod fails
    // the flag and must be refused before any resolve/sign — unchanged behaviour
    // from the prior hardcoded isModerator gate, now expressed via the flag.
    mockSession.value = { user: { id: 99, bannedAt: null, isModerator: false } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect((res._body as { error: string }).error).toMatch(/not available/i);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
  });

  it('mint gate (anon, flag mod-only): anon caller is rejected when appBlocks is NOT available', async () => {
    // The prod posture: anon (no session) fails the `appBlocks` flag (mod-only),
    // so minting is refused with 403 — anon never mints in prod today. This is
    // the (b) acceptance case: anon mint blocked when appBlocks not available.
    mockSession.value = null; // anonymous
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect((res._body as { error: string }).error).toMatch(/not available/i);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
  });

  it('system account: refused with the same 403 as the flag gate, before any install lookup or mint', async () => {
    // A moderator passes the appBlocks flag, so only the system-account check can refuse here.
    mockSession.value = {
      user: { id: 77, bannedAt: null, isModerator: true, meta: { systemAccount: true } },
    } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect((res._body as { error: string }).error).toBe('Apps are not available to this account');
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('mints nothing for an impersonation, before any install lookup', async () => {
    const impersonation = {
      user: { id: 42, bannedAt: null, isModerator: true },
      impersonatedBy: 7,
    };
    mockSession.value = impersonation as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect(res._body).toEqual({
      error: 'impersonation_refused',
      message: 'Apps are paused while impersonating',
    });
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
    expect(mockTokenService.sign).not.toHaveBeenCalled();

    // Control: the same session without the impersonation mints.
    mockSession.value = { user: impersonation.user } as never;
    const ok = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), ok);
    expect(ok._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalled();
  });

  it('M1: banned user is rejected at issuance', async () => {
    // Mod (passes the Phase-2 mint-gate) but banned → rejected at the ban check.
    mockSession.value = { user: { id: 99, bannedAt: new Date(), isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('M1: soft-deleted user is rejected at issuance', async () => {
    // Mod (passes the Phase-2 mint-gate) but soft-deleted → rejected downstream.
    mockSession.value = { user: { id: 99, bannedAt: null, isModerator: true } } as never;
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: new Date(), bannedAt: null });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('graceful drop: a removed/unknown scope in the approved snapshot does NOT 403 — it is dropped and the other scopes still mint', async () => {
    // A legacy app approved BEFORE `block:settings:*` (and `media:read:owned`)
    // were removed from the block-scope vocabulary still has them in its stored
    // manifest + approved snapshot. Removing them from the known set must NOT
    // break its mint: the now-unknown scope is dropped (it carried no capability)
    // and the app keeps minting its remaining enforced scope.
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...RESOLVED_INSTALL,
      appBlock: {
        ...RESOLVED_INSTALL.appBlock,
        manifest: { scopes: ['models:read:self', 'block:settings:read'] },
        approvedScopes: ['models:read:self', 'block:settings:read'],
        app: { allowedScopes: 4n /* ModelsRead bit set */ },
      },
    });
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    // NOT a 403 — the removed scope is dropped gracefully rather than rejected.
    expect(res._status).toBe(200);
    const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { scopes: string[] };
    // models:read:self is consent-exempt (allow-by-default) so it signs; the
    // removed block:settings:read is omitted from the JWT entirely.
    expect(signArgs.scopes).toEqual(['models:read:self']);
    expect(signArgs.scopes).not.toContain('block:settings:read');
  });

  it('scope allowlist: rejects when manifest carries scopes the OauthClient doesnt allow', async () => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...RESOLVED_INSTALL,
      appBlock: {
        ...RESOLVED_INSTALL.appBlock,
        manifest: { scopes: ['models:read:self', 'buzz:read:self'] },
        approvedScopes: ['models:read:self', 'buzz:read:self'],
        app: { allowedScopes: 4n /* only ModelsRead bit set; BuzzRead missing */ },
      },
    });
    // Mod session: pass the Phase-2 mint-gate so the scope-allowlist check
    // (which fires after the mod-gate) is what produces the 403.
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect((res._body as { rejected?: string[] }).rejected).toContain('buzz:read:self');
  });

  it('schema: rejects body missing modelId/slotId in slotContext', async () => {
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: { blockInstanceId: 'bki_x', slotContext: {} },
      }),
      res
    );
    expect(res._status).toBe(400);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
  });

  it('429: the per-IP mint limit answers Retry-After and the abuse meta, before any lookup', async () => {
    // The 121st mint from one IP in the window (PER_IP_RATE_LIMIT_MAX = 120).
    mockRedis.incrBy.mockResolvedValueOnce(121);
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(429);
    expect(res._headers['retry-after']).toBe('60');
    expect(res._body).toEqual({
      error: 'Rate limit exceeded',
      message: 'Rate limit exceeded',
      code: 'TOO_MANY_REQUESTS',
      rateLimit: {
        retryAfterSeconds: 60,
        retryAt: expect.any(String),
        id: 'apps.block-token-mint-ip',
        kind: 'abuse',
      },
    });
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('429: the per-(subject, instance) mint limit answers Retry-After and the abuse meta', async () => {
    mockTokenService.checkRateLimit.mockResolvedValueOnce(false);
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(429);
    expect(res._headers['retry-after']).toBe('60');
    expect((res._body as { rateLimit?: unknown }).rateLimit).toEqual({
      retryAfterSeconds: 60,
      retryAt: expect.any(String),
      id: 'apps.block-token-mint',
      kind: 'abuse',
    });
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('404: returns "Block install not found" when the resolver returns null', async () => {
    // E.g. caller-supplied modelId doesn't match the install row, or the
    // install row was deleted between page load and token mint.
    mockBlockRegistry.resolveBlockInstance.mockResolvedValueOnce(null);
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(404);
    expect((res._body as { error: string }).error).toMatch(/not found/i);
  });

  it('JWT ctx: modelId/slotId come from the validated install — never from raw slotContext', async () => {
    // Even when the caller asserts a different slotId in slotContext, the
    // resolver pins the auth context against (modelId, slotId) from the
    // request — and we re-stamp ctx from the resolved row. An attacker who
    // lies about slotId here triggers a 404 (resolver returns null), not a
    // mint against the wrong slot.
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: validBody({ slotId: 'model.sidebar_top' }),
      }),
      res
    );
    expect(res._status).toBe(200);
    const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as {
      ctx: Record<string, unknown>;
    };
    // The resolved install row has slotId='model.sidebar_top'.
    expect(signArgs.ctx.slotId).toBe('model.sidebar_top');
    expect(signArgs.ctx.modelId).toBe(12345);
  });

  it('JWT ctx: extra slotContext fields beyond modelId/slotId never reach the JWT', async () => {
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: validBody({
          modelName: 'evil',
          modelType: 42,
          modelVersionId: '99',
        }),
      }),
      res
    );
    expect(res._status).toBe(200);
    const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as {
      ctx: Record<string, unknown>;
    };
    expect(signArgs.ctx.modelName).toBeUndefined();
    expect(signArgs.ctx.modelType).toBeUndefined();
    expect(signArgs.ctx.modelVersionId).toBeUndefined();
  });

  it('synthetic id (bus_pub_*): mints when resolver validates publisher subscription', async () => {
    // Demonstrates the bug fix — pre-fix the handler did a raw findUnique
    // on a synthetic id and 404'd. Post-fix the resolver returns a record
    // with source='publisher_subscription'.
    mockBlockRegistry.resolveBlockInstance.mockResolvedValueOnce({
      ...RESOLVED_INSTALL,
      source: 'publisher_subscription',
    });
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: {
          blockInstanceId: 'bus_pub_abc',
          slotContext: { modelId: 12345, slotId: 'model.sidebar_top' },
        },
      }),
      res
    );
    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalled();
  });

  // ==========================================================================
  // A6 — per-user scope-grant consent. Scenario: approve v1 (scope A) → install
  // (grant A) → approve v2 (scope A + B). A token minted for the existing
  // install carries ONLY A until a grant for B exists; the response signals
  // needs_consent for B. Granting B then mints A + B. A revoked grant withholds.
  //
  // These set isModerator (App Blocks is mod-only today — the mint path 403s
  // non-mods before the consent gate). The resolver returns a v2 install
  // (manifest A + B); the grant ledger is what gates which scopes sign.
  // ==========================================================================
  const V2_INSTALL = {
    ...RESOLVED_INSTALL,
    appBlock: {
      ...RESOLVED_INSTALL.appBlock,
      manifest: { scopes: ['models:read:self', 'buzz:read:self'] },
      approvedScopes: ['models:read:self', 'buzz:read:self'],
      app: { allowedScopes: 4n | 65536n /* ModelsRead | BuzzRead */ },
    },
  };

  it('A6: existing install (granted A only) mints ONLY A + signals needs_consent for B', async () => {
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue(V2_INSTALL);
    // The viewer granted scope A (models:read:self) at v1 install; never B.
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['models:read:self'],
      revokedAt: null,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(200);
    const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { scopes: string[] };
    expect(signArgs.scopes).toEqual(['models:read:self']); // only A signed
    const body = res._body as { needsConsent: boolean; missingScopes: string[] };
    expect(body.needsConsent).toBe(true);
    expect(body.missingScopes).toEqual(['buzz:read:self']); // B withheld
  });

  it('A6: after granting B, the token mints A + B with no needs_consent', async () => {
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue(V2_INSTALL);
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['models:read:self', 'buzz:read:self'],
      revokedAt: null,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(200);
    const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { scopes: string[] };
    expect(new Set(signArgs.scopes)).toEqual(new Set(['models:read:self', 'buzz:read:self']));
    const body = res._body as { needsConsent: boolean; missingScopes: string[] };
    expect(body.needsConsent).toBe(false);
    expect(body.missingScopes).toEqual([]);
  });

  it('A6: a revoked grant withholds every consent-gated scope (exempt scopes still sign)', async () => {
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue(V2_INSTALL);
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['models:read:self', 'buzz:read:self'],
      revokedAt: new Date(), // revoked → treated as empty
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(200);
    const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { scopes: string[] };
    // models:read:self is consent-exempt (allow-by-default) so it signs even
    // with the grant revoked; only the gated buzz:read:self is withheld.
    expect(signArgs.scopes).toEqual(['models:read:self']);
    const body = res._body as { needsConsent: boolean; missingScopes: string[] };
    expect(body.needsConsent).toBe(true);
    expect(new Set(body.missingScopes)).toEqual(new Set(['buzz:read:self']));
  });

  it('A6: consent-exempt scopes (apps:storage:*) sign even with no grant', async () => {
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...RESOLVED_INSTALL,
      appBlock: {
        ...RESOLVED_INSTALL.appBlock,
        manifest: { scopes: ['apps:storage:read'] },
        approvedScopes: ['apps:storage:read'],
        app: { allowedScopes: 4n },
      },
    });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue(null); // no grant at all
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(200);
    const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { scopes: string[] };
    expect(signArgs.scopes).toEqual(['apps:storage:read']);
    const body = res._body as { needsConsent: boolean };
    expect(body.needsConsent).toBe(false);
  });

  // ==========================================================================
  // Anonymous conversion — when the appBlocks flag is public (preview/GA), an
  // anon caller mints a token carrying ONLY the anon-safe scope subset (every
  // consent-gated `:self`/owned/money/tip scope STRIPPED), instead of a 403.
  // ==========================================================================

  // PAGE-ONLY LAUNCH GATE: an anon caller is a non-moderator, and these bodies
  // mint a MODEL slot (model.sidebar_top) — a NON-launch slot. The launch belt
  // therefore rejects the mint with 403 BEFORE the anon scope-strip runs. (The
  // anon scope-strip invariant — money/self scopes withheld for anon — is now
  // exercised on the PAGE path, where a non-mod CAN mint: see
  // src/tests/api/v1/block-tokens/page-mint.test.ts.) These two tests previously
  // asserted the pre-launch-gate "anon mints a model-slot token with scopes
  // stripped, not 403"; under page-only launch that path is closed for non-mods.
  it('anon mint (flag public) + MODEL slot: rejected by the page-only launch belt (403), never signs', async () => {
    const flagMod = await import('~/server/services/feature-flags.service');
    // Flag widened to public: anon now passes the master appBlocks flag gate…
    (flagMod.getFeatureFlags as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
      appBlocks: true,
      appBlocksModelSlots: true,
    });
    mockSession.value = null; // anonymous (non-mod)
    // generate-from-model's real manifest: models:read:self + ai:write:budgeted,
    // on a MODEL slot (RESOLVED_INSTALL.slotId = model.sidebar_top).
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...RESOLVED_INSTALL,
      appBlock: {
        ...RESOLVED_INSTALL.appBlock,
        manifest: { scopes: ['models:read:self', 'ai:write:budgeted'] },
        approvedScopes: ['models:read:self', 'ai:write:budgeted'],
        app: { allowedScopes: 4n | 32768n /* ModelsRead | AIServicesWrite */ },
      },
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    // …but the model slot is non-launch → 403 from the launch belt, no token.
    expect(res._status).toBe(403);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('authed NON-MOD mint (flag public) + MODEL slot: rejected by the launch belt (403)', async () => {
    // The defense-in-depth belt also catches an AUTHENTICATED non-mod (a model
    // install shouldn't exist for them after the install-path gate, but the mint
    // refuses anyway). Mods are unaffected (covered by 'authed-mod mint' below).
    const flagMod = await import('~/server/services/feature-flags.service');
    (flagMod.getFeatureFlags as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
      appBlocks: true,
      appBlocksModelSlots: true,
    });
    mockSession.value = { user: { id: 77, bannedAt: null, isModerator: false } } as never;
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...RESOLVED_INSTALL,
      appBlock: {
        ...RESOLVED_INSTALL.appBlock,
        manifest: { scopes: ['models:read:self'] },
        approvedScopes: ['models:read:self'],
        app: { allowedScopes: 4n },
      },
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(403);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('authed-mod mint: unchanged — manifest scopes sign when granted', async () => {
    // (c) acceptance: the authed-mod path is behaviour-identical. Mod passes the
    // flag; default grant ledger has everything granted; both scopes sign.
    mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...RESOLVED_INSTALL,
      appBlock: {
        ...RESOLVED_INSTALL.appBlock,
        manifest: { scopes: ['models:read:self', 'buzz:read:self'] },
        approvedScopes: ['models:read:self', 'buzz:read:self'],
        app: { allowedScopes: 4n | 65536n },
      },
    });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['models:read:self', 'buzz:read:self'],
      revokedAt: null,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(200);
    const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as {
      scopes: string[];
      userId: number | null;
    };
    expect(new Set(signArgs.scopes)).toEqual(new Set(['models:read:self', 'buzz:read:self']));
    expect(signArgs.userId).toBe(42);
  });

  describe('a restricted account keeps its read scopes but is never issued spend', () => {
    const SPEND_INSTALL = {
      ...RESOLVED_INSTALL,
      settings: { buzz_budget_per_gen: 100 },
      appBlock: {
        ...RESOLVED_INSTALL.appBlock,
        manifest: { scopes: ['models:read:self', 'ai:write:budgeted'] },
        approvedScopes: ['models:read:self', 'ai:write:budgeted'],
        app: { allowedScopes: 4n | 32768n /* ModelsRead | AIServicesWrite */ },
      },
    };

    async function mint({ muted, granted }: { muted: boolean; granted: string[] }) {
      mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
      mockBlockRegistry.resolveBlockInstance.mockResolvedValue(SPEND_INSTALL);
      mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null, muted });
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: granted,
        revokedAt: null,
      });
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
      const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as {
        scopes: string[];
        buzzBudget?: number;
      };
      return {
        status: res._status,
        signArgs,
        body: res._body as { needsConsent: boolean; missingScopes: string[] },
      };
    }

    it('signs the read scope only, with no budget', async () => {
      const { status, signArgs } = await mint({
        muted: true,
        granted: ['models:read:self', 'ai:write:budgeted'],
      });
      expect(status).toBe(200);
      expect(signArgs.scopes).toEqual(['models:read:self']);
      expect(signArgs.buzzBudget).toBeUndefined();
    });

    it('does not ask the viewer to consent to a scope it cannot be given', async () => {
      const { body } = await mint({ muted: true, granted: ['models:read:self'] });
      expect(body.needsConsent).toBe(false);
      expect(body.missingScopes).toEqual([]);
    });

    it('CONTROL: an unrestricted account is issued spend with its budget', async () => {
      const { status, signArgs } = await mint({
        muted: false,
        granted: ['models:read:self', 'ai:write:budgeted'],
      });
      expect(status).toBe(200);
      expect(new Set(signArgs.scopes)).toEqual(new Set(['models:read:self', 'ai:write:budgeted']));
      expect(signArgs.buzzBudget).toBe(100);
    });
  });

  // ===========================================================================
  // NSFW-APP-RED-ONLY — host-driven maturity ceiling + mature-app refusal.
  // ===========================================================================
  /**
   * 🔴 `effectiveBrowsingLevel` — the per-VIEWER narrowing of `maxBrowsingLevel`.
   *
   * `maxBrowsingLevel` is a property of the DOMAIN: every viewer on
   * `civitai.red` is handed the identical, maximally-wide ceiling, so a block
   * rendering mature affordances off it shows them to a viewer whose own
   * setting says PG. This field is the domain ceiling intersected with the
   * viewer's own level (`getServerBrowsingLevel` — the platform's existing
   * source of truth, reused rather than re-derived).
   *
   * 🔴 EVERY CASE BELOW MAKES THE DOMAIN AND THE VIEWER DISAGREE. The two
   * disagree in BOTH directions in production (red ⇒ the domain is wider; blue
   * ⇒ the viewer is wider), and a fixture where they agree cannot tell an
   * intersection apart from either operand.
   *
   * The mocked `getFeatureFlags` must return `canViewNsfw` here — the route
   * reads it to decide whether the viewer's saved level is honoured at all —
   * so each case sets it explicitly rather than inheriting the suite default.
   */
  describe('effectiveBrowsingLevel (per-viewer ceiling in the mint response)', () => {
    async function mintAs(opts: {
      host: string;
      canViewNsfw: boolean;
      user: Record<string, unknown> | null;
    }) {
      const flagMod = await import('~/server/services/feature-flags.service');
      (flagMod.getFeatureFlags as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
        appBlocks: true,
        appBlocksModelSlots: true,
        canViewNsfw: opts.canViewNsfw,
      });
      mockSession.value = (opts.user ? { user: opts.user } : null) as never;
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: `https://${opts.host}`,
          headers: { host: opts.host },
          body: validBody(),
        }),
        res
      );
      return res;
    }

    const modBase = { id: 42, bannedAt: null, isModerator: true };

    it('🔴 red domain + a viewer with NSFW OFF → PG, NOT the domain ceiling', async () => {
      // The direction the feature exists for: the domain permits everything and
      // the viewer permits PG. An implementation that echoed `maxBrowsingLevel`
      // would return all-levels here.
      const { allBrowsingLevelsFlag, publicBrowsingLevelsFlag } = await import(
        '~/shared/constants/browsingLevel.constants'
      );
      const res = await mintAs({
        host: 'civitai.red',
        canViewNsfw: true,
        user: { ...modBase, showNsfw: false, browsingLevel: allBrowsingLevelsFlag },
      });
      expect(res._status).toBe(200);
      const body = res._body as { maxBrowsingLevel: number; effectiveBrowsingLevel: number };
      expect(body.maxBrowsingLevel).toBe(allBrowsingLevelsFlag);
      expect(body.effectiveBrowsingLevel).toBe(publicBrowsingLevelsFlag);
      expect(body.effectiveBrowsingLevel).not.toBe(body.maxBrowsingLevel);
      // 🔴 The signed token carries the same per-viewer level the media gate judges by.
      expect(mockTokenService.sign).toHaveBeenLastCalledWith(
        expect.objectContaining({ viewerBrowsingLevel: publicBrowsingLevelsFlag })
      );
    });

    it('red domain + a full-NSFW viewer → the full ceiling (not a blanket clamp)', async () => {
      const { allBrowsingLevelsFlag } = await import('~/shared/constants/browsingLevel.constants');
      const res = await mintAs({
        host: 'civitai.red',
        canViewNsfw: true,
        user: { ...modBase, showNsfw: true, browsingLevel: allBrowsingLevelsFlag },
      });
      expect((res._body as { effectiveBrowsingLevel: number }).effectiveBrowsingLevel).toBe(
        allBrowsingLevelsFlag
      );
    });

    it('red domain + a PG13-capped viewer → PG13, strictly between the two extremes', async () => {
      // A third distinct value, so the assertion cannot be satisfied by either
      // "always the domain ceiling" or "always PG".
      const { NsfwLevel } = await import('~/server/common/enums');
      const { Flags } = await import('~/shared/utils/flags');
      const level = Flags.addFlag(NsfwLevel.PG, NsfwLevel.PG13);
      const res = await mintAs({
        host: 'civitai.red',
        canViewNsfw: true,
        user: { ...modBase, showNsfw: true, browsingLevel: level },
      });
      expect((res._body as { effectiveBrowsingLevel: number }).effectiveBrowsingLevel).toBe(level);
    });

    it('🔴 a full-NSFW viewer on civitai.com CANNOT widen past the SFW domain ceiling', async () => {
      // The widening case. `canViewNsfw` is true site-wide on blue, so the raw
      // viewer level here carries R/X/XXX while the App-Blocks domain ceiling is
      // SFW. Projecting the viewer's raw level would hand a publisher the mature
      // bits on a domain whose whole point is that they are not allowed.
      const { allBrowsingLevelsFlag, sfwBrowsingLevelsFlag, nsfwBrowsingLevelsFlag } = await import(
        '~/shared/constants/browsingLevel.constants'
      );
      const { Flags } = await import('~/shared/utils/flags');
      const res = await mintAs({
        host: 'civitai.com',
        canViewNsfw: true,
        user: { ...modBase, showNsfw: true, browsingLevel: allBrowsingLevelsFlag },
      });
      expect(res._status).toBe(200);
      const body = res._body as { maxBrowsingLevel: number; effectiveBrowsingLevel: number };
      expect(body.maxBrowsingLevel).toBe(sfwBrowsingLevelsFlag);
      expect(body.effectiveBrowsingLevel).toBe(sfwBrowsingLevelsFlag);
      expect(body.effectiveBrowsingLevel).not.toBe(allBrowsingLevelsFlag);
      // The specific harm: no mature bit survives.
      expect(Flags.intersects(body.effectiveBrowsingLevel, nsfwBrowsingLevelsFlag)).toBe(false);
    });

    it('a signed-in viewer with NO saved level on red → PG (fail-closed, not the ceiling)', async () => {
      const { allBrowsingLevelsFlag, publicBrowsingLevelsFlag } = await import(
        '~/shared/constants/browsingLevel.constants'
      );
      const res = await mintAs({
        host: 'civitai.red',
        canViewNsfw: true,
        user: { ...modBase, showNsfw: true, browsingLevel: null },
      });
      const body = res._body as { maxBrowsingLevel: number; effectiveBrowsingLevel: number };
      expect(body.maxBrowsingLevel).toBe(allBrowsingLevelsFlag);
      expect(body.effectiveBrowsingLevel).toBe(publicBrowsingLevelsFlag);
    });

    it('the response ALWAYS carries a level that is a subset of maxBrowsingLevel', async () => {
      // Structural, over every case this suite can produce: whatever the pair,
      // `effective & ~max` is empty. A block can never widen its own ceiling.
      const cases = [
        { host: 'civitai.red', canViewNsfw: true, browsingLevel: 31, showNsfw: true },
        { host: 'civitai.red', canViewNsfw: true, browsingLevel: 1, showNsfw: true },
        { host: 'civitai.com', canViewNsfw: true, browsingLevel: 31, showNsfw: true },
        { host: 'civitai.com', canViewNsfw: false, browsingLevel: 31, showNsfw: true },
      ];
      for (const c of cases) {
        const res = await mintAs({
          host: c.host,
          canViewNsfw: c.canViewNsfw,
          user: { ...modBase, showNsfw: c.showNsfw, browsingLevel: c.browsingLevel },
        });
        const body = res._body as { maxBrowsingLevel: number; effectiveBrowsingLevel: number };
        expect(typeof body.effectiveBrowsingLevel).toBe('number');
        expect(body.effectiveBrowsingLevel & ~body.maxBrowsingLevel).toBe(0);
      }
    });
  });

  describe('NSFW-app-red-only maturity', () => {
    it('red-capable host (civitai.red) mints the FULL mature ceiling', async () => {
      mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
      const { allBrowsingLevelsFlag } = await import('~/shared/constants/browsingLevel.constants');
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: 'https://civitai.red',
          headers: { host: 'civitai.red' },
          body: validBody(),
        }),
        res
      );
      expect(res._status).toBe(200);
      expect(mockTokenService.sign).toHaveBeenCalled();
      const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { maxBrowsingLevel: number };
      expect(signArgs.maxBrowsingLevel).toBe(allBrowsingLevelsFlag);
      expect((res._body as { maxBrowsingLevel: number }).maxBrowsingLevel).toBe(
        allBrowsingLevelsFlag
      );
    });

    it('civitai.red signs domain "red" though getRequestDomainColor reads it as blue', async () => {
      // civitai.red is configured as both blue and red, and the real resolver
      // first-matches blue for it.
      const serverDomain = await import('~/server/utils/server-domain');
      vi.mocked(serverDomain.getRequestDomainColor).mockReturnValueOnce('blue');
      mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: 'https://civitai.red',
          headers: { host: 'civitai.red' },
          body: validBody(),
        }),
        res
      );
      expect(res._status).toBe(200);
      const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { domain: string | null };
      expect(signArgs.domain).toBe('red');
      expect((res._body as { domain: string | null }).domain).toBe('red');
    });

    it('civitai.com keeps domain "blue"', async () => {
      const serverDomain = await import('~/server/utils/server-domain');
      vi.mocked(serverDomain.getRequestDomainColor).mockReturnValueOnce('blue');
      mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: 'https://civitai.com',
          headers: { host: 'civitai.com' },
          body: validBody(),
        }),
        res
      );
      expect(res._status).toBe(200);
      const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { domain: string | null };
      expect(signArgs.domain).toBe('blue');
      expect((res._body as { domain: string | null }).domain).toBe('blue');
    });

    it('civitai.green keeps domain "green" and the SFW ceiling', async () => {
      const serverDomain = await import('~/server/utils/server-domain');
      vi.mocked(serverDomain.getRequestDomainColor).mockReturnValueOnce('green');
      mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
      const { sfwBrowsingLevelsFlag } = await import('~/shared/constants/browsingLevel.constants');
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: 'https://civitai.green',
          headers: { host: 'civitai.green' },
          body: validBody(),
        }),
        res
      );
      expect(res._status).toBe(200);
      const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as {
        domain: string | null;
        maxBrowsingLevel: number;
      };
      expect(signArgs.domain).toBe('green');
      expect(signArgs.maxBrowsingLevel).toBe(sfwBrowsingLevelsFlag);
      expect((res._body as { domain: string | null }).domain).toBe('green');
    });

    it('civitai.com (non-red host) keeps the SFW ceiling (not the mature flag)', async () => {
      mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
      const { allBrowsingLevelsFlag, sfwBrowsingLevelsFlag } = await import(
        '~/shared/constants/browsingLevel.constants'
      );
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: 'https://civitai.com',
          headers: { host: 'civitai.com' },
          body: validBody(),
        }),
        res
      );
      expect(res._status).toBe(200);
      const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { maxBrowsingLevel: number };
      expect(signArgs.maxBrowsingLevel).not.toBe(allBrowsingLevelsFlag);
      expect(signArgs.maxBrowsingLevel).toBe(sfwBrowsingLevelsFlag);
    });

    it('a MATURE-rated app is REFUSED (403) on civitai.com (fail-closed cross-check)', async () => {
      mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
        ...RESOLVED_INSTALL,
        appBlock: {
          ...RESOLVED_INSTALL.appBlock,
          manifest: { scopes: ['models:read:self'], contentRating: 'x' },
        },
      });
      mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: 'https://civitai.com',
          headers: { host: 'civitai.com' },
          body: validBody(),
        }),
        res
      );
      expect(res._status).toBe(403);
      expect(mockTokenService.sign).not.toHaveBeenCalled();
    });

    it('a MATURE-rated app MINTS on civitai.red (with the mature ceiling) for a viewer with X', async () => {
      mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
        ...RESOLVED_INSTALL,
        appBlock: {
          ...RESOLVED_INSTALL.appBlock,
          manifest: { scopes: ['models:read:self'], contentRating: 'x' },
        },
      });
      // An X app also needs X in the viewer's browsing level (PG|PG13|R|X = 15).
      const flagMod = await import('~/server/services/feature-flags.service');
      (flagMod.getFeatureFlags as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
        appBlocks: true,
        appBlocksModelSlots: true,
        canViewNsfw: true,
      });
      mockSession.value = {
        user: { id: 42, bannedAt: null, isModerator: true, showNsfw: true, browsingLevel: 15 },
      } as never;
      const { allBrowsingLevelsFlag } = await import('~/shared/constants/browsingLevel.constants');
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: 'https://civitai.red',
          headers: { host: 'civitai.red' },
          body: validBody(),
        }),
        res
      );
      expect(res._status).toBe(200);
      const signArgs = mockTokenService.sign.mock.calls.at(-1)?.[0] as { maxBrowsingLevel: number };
      expect(signArgs.maxBrowsingLevel).toBe(allBrowsingLevelsFlag);
    });

    /**
     * 🔴 THE MODEL-SLOT MINT FOLLOWS THE VIEWER'S BROWSING LEVEL TOO. On civitai.red an R/X
     * block needs that rating in the viewer's level, or no token is issued — so a direct mint
     * cannot bypass `blocks.listForModel` omitting the block. Refused with the same 403 shape
     * as the host refusal. G/PG/PG-13 are not gated by the level.
     */
    describe("model-slot mint — R/X blocks follow the viewer's browsing level", () => {
      async function mintModelSlot(rating: string, user: Record<string, unknown> | null) {
        mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
          ...RESOLVED_INSTALL,
          appBlock: {
            ...RESOLVED_INSTALL.appBlock,
            manifest: { scopes: ['models:read:self'], contentRating: rating },
          },
        });
        const flagMod = await import('~/server/services/feature-flags.service');
        (flagMod.getFeatureFlags as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
          appBlocks: true,
          appBlocksModelSlots: true,
          canViewNsfw: true,
        });
        mockSession.value = (user ? { user } : null) as never;
        const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
        const res = makeRes();
        await handler(
          makeReq({
            origin: 'https://civitai.red',
            headers: { host: 'civitai.red' },
            body: validBody(),
          }),
          res
        );
        return res;
      }
      const viewer = (browsingLevel: number) => ({
        id: 42,
        bannedAt: null,
        isModerator: true,
        showNsfw: true,
        browsingLevel,
      });

      // Signed-out is not a case here: a model-slot mint by a signed-out (non-moderator) caller is
      // refused earlier by the page-only launch gate ("This app type isn't available yet"), so it
      // can never reach this guard. The run-page mint covers signed-out (page-mint.test.ts).
      it.each([
        ['a PG-only viewer', viewer(1)],
        ['a PG+PG-13 viewer', viewer(3)],
      ])('🔴 refuses an R block for %s on civitai.red — no token', async (_label, user) => {
        const res = await mintModelSlot('r', user);
        expect(res._status).toBe(403);
        // THIS guard's refusal, not an earlier 403 — which would pass vacuously.
        expect(res._body).toEqual({ error: 'This app is hidden by your browsing settings.' });
        expect(mockTokenService.sign).not.toHaveBeenCalled();
        expect(JSON.stringify(res._body)).not.toContain('jwt.signed.value');
        expect(res._body).not.toHaveProperty('token');
      });

      it('an R-enabled viewer gets a token for the R block', async () => {
        const res = await mintModelSlot('r', viewer(7));
        expect(res._status).toBe(200);
        expect((res._body as { token: string }).token).toBe('jwt.signed.value');
      });

      it('🔴 X needs X: an R-enabled viewer is refused an X block', async () => {
        const res = await mintModelSlot('x', viewer(7));
        expect(res._status).toBe(403);
        expect(res._body).toEqual({ error: 'This app is hidden by your browsing settings.' });
        expect(mockTokenService.sign).not.toHaveBeenCalled();
      });

      it('a PG-13 block still mints for a PG-only viewer (not gated by the level)', async () => {
        const res = await mintModelSlot('pg13', viewer(1));
        expect(res._status).toBe(200);
      });
    });

    it('an SFW (g) app mints fine on civitai.com (host gate only touches mature)', async () => {
      mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
        ...RESOLVED_INSTALL,
        appBlock: {
          ...RESOLVED_INSTALL.appBlock,
          manifest: { scopes: ['models:read:self'], contentRating: 'g' },
        },
      });
      mockSession.value = { user: { id: 42, bannedAt: null, isModerator: true } } as never;
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(
        makeReq({
          origin: 'https://civitai.com',
          headers: { host: 'civitai.com' },
          body: validBody(),
        }),
        res
      );
      expect(res._status).toBe(200);
      expect(mockTokenService.sign).toHaveBeenCalled();
    });
  });

  // Last in file: this test resets modules to swap out the env mock; vitest
  // doesn't re-establish the module mocks afterwards, so subsequent tests
  // would see uninitialised env. Keep it terminal.
  it('returns 503 when keys are not configured', async () => {
    vi.resetModules();
    vi.doMock('~/env/server', () => ({
      env: { NEXTAUTH_URL: 'https://civitai.com', TRPC_ORIGINS: [] },
    }));
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: validBody() }), res);
    expect(res._status).toBe(503);
    vi.doUnmock('~/env/server');
    vi.resetModules();
  });
});
