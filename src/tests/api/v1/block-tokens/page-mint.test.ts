import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbWrite = dbMock.dbWrite;

/**
 * W10 — handler-level coverage for the PAGE token-mint path of
 * POST /api/v1/block-tokens (entityType: 'none').
 *
 * Mirrors the model-path harness in index.test.ts (mocks auth/registry/redis/
 * token-service/flags) and asserts the W10 invariants:
 *   - page mint carries NO money scopes (the page hard rule rejects them)
 *   - page mint is gated on the `appBlocksPages` flag (in ADDITION to appBlocks)
 *     and on the app being approved (resolvePageBlock → null ⇒ 404, no token)
 *   - a stateless page resolves with NO subscription row (resolvePageBlock, not
 *     resolveBlockInstance) and stamps ctx { slotId, entityType:'none' } (no
 *     modelId — so it can never satisfy a model-bound check)
 *   - the MODEL path stays byte-identical: ctx is exactly { modelId, slotId }
 *     (no entityType field) for the canonical generate-from-model manifest.
 */

const { mockRedis, mockSession, mockTokenService, mockBlockRegistry, mockFlags } = vi.hoisted(
  () => {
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
      resolvePageBlock: vi.fn<(...args: any[]) => Promise<any>>(),
      // Phase 2 dev-tunnel author-own mint resolver — default null (not owned), so
      // the dev branch cleanly `continue`s to the bare 404 in this suite.
      resolveDevPageBlockForAuthor: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
    };
    // Flag mock that both the master + pages flag default ON for a mod.
    const flags = {
      getFeatureFlags: vi.fn(({ user }: { user?: { isModerator?: boolean } }) => ({
        appBlocks: !!user?.isModerator,
        appBlocksModelSlots: !!user?.isModerator,
        appBlocksPages: !!user?.isModerator,
      })),
    };
    return {
      mockRedis: redis,
      mockSession: session,
      mockTokenService: tokenService,
      mockBlockRegistry: blockRegistry,
      mockFlags: flags,
    };
  }
);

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
  // civitai.red is an allowed origin too, so the browsing-level cases below reach the mint.
  getAllServerHosts: () => ['civitai.com', 'civitai.red'],
  // #2670 (color-domain maturity) added a getRequestDomainColor(req) call to the
  // mint. The test reqs carry no `host` header, so the real impl returns
  // undefined → SFW ceiling; mirror that here so the module mock stays complete.
  getRequestDomainColor: () => undefined,
  // The red-capable host and the mature-rating rule, mirrored as in index.test.ts so the
  // browsing-level cases below can run on civitai.red.
  isHostForColor: (host: string, color: string) =>
    color === 'red' && (host === 'civitai.red' || host === 'www.civitai.red'),
  isMatureContentRating: (rating: unknown) =>
    typeof rating === 'string' && (rating.toLowerCase() === 'r' || rating.toLowerCase() === 'x'),
}));
vi.mock('~/server/services/feature-flags.service', () => mockFlags);
// Phase 2 dev-tunnel flag helpers (dynamically imported by the mint's dev branch).
// Default OFF in this suite so the dev branch `continue`s → the bare 404 path the
// W10 page-mint tests assert. The dev-mint behaviour has its own suite
// (dev-tunnel-mint.test.ts).
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksAuthorEnabled: vi.fn(async () => false),
  isAppBlocksDevTunnelEnabled: vi.fn(async () => false),
  isAppBlocksDevTunnelUnsubmittedSpendEnabled: vi.fn(async () => false),
  // PHASE 3 (private run) is reached on this path, BEFORE the bare 404, so the
  // mint imports this accessor. `false` is both the correct default for these
  // suites (none of them exercises the private-run branch) and the flag's real
  // ship state: it is base-off in Flipt until PR 3 creates the row. A missing key
  // here does not fail open — it throws, which is how this was found.
  isAppBlocksPrivateRunEnabled: vi.fn(async () => false),
  // The listing-level run gate's cohort floor. Reached only when the backing listing carries a
  // level (the shared db mock's `$queryRaw` answers none by default). User 77 stands in for the
  // tester cohort so the `testers` level can be exercised without a Flipt eval.
  resolveViewerAudienceFloor: vi.fn(
    async (opts?: { user?: { id?: number; isModerator?: boolean } }) =>
      opts?.user?.isModerator ? 'moderators' : opts?.user?.id === 77 ? 'testers' : 'public'
  ),
}));

function makeReq(opts: {
  method?: string;
  origin?: string;
  body?: unknown;
  headers?: Record<string, string>;
}): NextApiRequest {
  return {
    method: opts.method ?? 'POST',
    headers: { origin: opts.origin, ...opts.headers },
    body: opts.body,
    socket: { remoteAddress: '127.0.0.1' },
    query: {},
  } as unknown as NextApiRequest;
}

function makeRes() {
  const res = {
    _status: 0,
    _body: null as unknown,
    _headers: {} as Record<string, string>,
    setHeader: vi.fn(function (this: any, name: string, value: string) {
      this._headers[name.toLowerCase()] = value;
      return this;
    }),
    status: vi.fn(function (this: any, n: number) {
      this._status = n;
      return this;
    }),
    json: vi.fn(function (this: any, body: unknown) {
      this._body = body;
      return this;
    }),
    end: vi.fn(function (this: any) {
      return this;
    }),
    send: vi.fn(function (this: any, body: unknown) {
      this._body = body;
      return this;
    }),
  };
  return res as unknown as NextApiResponse & {
    _status: number;
    _body: any;
    _headers: Record<string, string>;
  };
}

// OAuth bits for the money scopes (token-scope.constants): AIServicesWrite
// (1<<15), BuzzRead (1<<16), SocialTip (1<<20). The page hard rule must reject
// a money scope EVEN WHEN the OAuth client allows it (otherwise the earlier
// OAuth-allowlist check would be what rejects, not the page rule).
const MONEY_BITS = (1n << 15n) | (1n << 16n) | (1n << 20n);

// An approved page app (no install row). resolvePageBlock returns this.
const PAGE_BLOCK = (
  manifestScopes: string[],
  approvedScopes = manifestScopes,
  allowedScopes = 0n
) => ({
  appBlock: {
    id: 'apb_page',
    blockId: 'hello-page',
    appId: 'appblk-hello-page',
    status: 'approved',
    // DEPLOY-GATE: deployed → run-mint proceeds (NULL would 409; see deploy-gate suite).
    currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
    manifest: { scopes: manifestScopes, page: { path: '/', title: 'Hello' } },
    approvedScopes,
    app: { allowedScopes },
  },
});

// OAuth bit that allows ai:write:budgeted (AIServicesWrite = 1<<15).
const AI_WRITE_BIT = 1n << 15n;

// An approved page app that declares the W10 generation-spend scope plus an
// (optional) manifest per-gen budget. The OAuth client allows ai:write:budgeted
// and the scope is in the approved set, so the budget path — not an allowlist
// gate — governs the outcome.
const PAGE_BUDGET_BLOCK = (manifestBudget?: number) => ({
  appBlock: {
    id: 'apb_page',
    blockId: 'hello-page',
    appId: 'appblk-hello-page',
    status: 'approved',
    currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
    manifest: {
      scopes: ['ai:write:budgeted'],
      page: {
        path: '/',
        title: 'Hello',
        ...(manifestBudget !== undefined ? { buzzBudgetPerGen: manifestBudget } : {}),
      },
    },
    approvedScopes: ['ai:write:budgeted'],
    app: { allowedScopes: AI_WRITE_BIT },
  },
});

const pageBody = (overrides: Record<string, unknown> = {}) => ({
  blockInstanceId: 'page_apb_page',
  slotContext: { entityType: 'none', slotId: 'app.page', ...overrides },
});

// The canonical generate-from-model model install (for the byte-identical test).
const MODEL_INSTALL = {
  source: 'install' as const,
  modelId: 12345,
  slotId: 'model.sidebar_top',
  enabled: true,
  settings: {},
  installedByUserId: 42,
  appBlock: {
    id: 'apb_gen',
    blockId: 'generate-from-model',
    appId: 'appblk-generate-from-model',
    status: 'approved',
    currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
    manifest: { scopes: ['models:read:self'] },
    approvedScopes: ['models:read:self'],
    app: { allowedScopes: 4n /* TokenScope.ModelsRead */ },
  },
};
const modelBody = () => ({
  blockInstanceId: 'bki_x',
  slotContext: { modelId: 12345, slotId: 'model.sidebar_top' },
});

const MOD = { user: { id: 42, isModerator: true, bannedAt: null } } as any;

describe('POST /api/v1/block-tokens — W10 page mint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.value = MOD;
    mockBlockRegistry.resolveBlockInstance.mockReset();
    mockBlockRegistry.resolvePageBlock.mockReset();
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['apps:storage:read', 'apps:storage:write'],
      revokedAt: null,
    });
    mockRedis.incrBy.mockResolvedValue(1);
    mockTokenService.checkRateLimit.mockResolvedValue(true);
    (mockFlags.getFeatureFlags as any).mockImplementation(
      ({ user }: { user?: { isModerator?: boolean } }) => ({
        appBlocks: !!user?.isModerator,
        appBlocksModelSlots: !!user?.isModerator,
        appBlocksPages: !!user?.isModerator,
      })
    );
  });

  it('mints a viewer-scoped page token via resolvePageBlock (no subscription row)', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(
      PAGE_BLOCK(['apps:storage:read', 'apps:storage:write'])
    );
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

    expect(res._status).toBe(200);
    // Stateless: the page path NEVER touches resolveBlockInstance.
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
    expect(mockBlockRegistry.resolvePageBlock).toHaveBeenCalledWith('apb_page', { db: 'write' });
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
    const signArg = mockTokenService.sign.mock.calls[0][0];
    // ctx is { slotId, entityType:'none' } with NO modelId — can't satisfy a
    // model-bound check.
    expect(signArg.ctx).toEqual({ slotId: 'app.page', entityType: 'none' });
    expect(signArg.ctx.modelId).toBeUndefined();
    expect(signArg.scopes).toEqual(['apps:storage:read', 'apps:storage:write']);
  });

  it('signs the version the run page loaded into a page token, and never into a model-slot token', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(
      PAGE_BLOCK(['apps:storage:read', 'apps:storage:write'])
    );
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    for (const runningVersionSha of ['abc123', null]) {
      mockTokenService.sign.mockClear();
      const res = makeRes();
      await handler(
        makeReq({ origin: 'https://civitai.com', body: { ...pageBody(), runningVersionSha } }),
        res
      );
      expect(res._status).toBe(200);
      expect(mockTokenService.sign.mock.calls[0][0].runningVersionSha).toBe(runningVersionSha);
    }

    // The load id rides the same way; a malformed one is a 400, not a token.
    const mountId = '0b6f3c2e-8d1a-4f7b-9c3e-2a5d6e7f8091';
    mockTokenService.sign.mockClear();
    const withMount = makeRes();
    await handler(
      makeReq({ origin: 'https://civitai.com', body: { ...pageBody(), mountId } }),
      withMount
    );
    expect(withMount._status).toBe(200);
    expect(mockTokenService.sign.mock.calls[0][0].mountId).toBe(mountId);
    mockTokenService.sign.mockClear();
    const badMount = makeRes();
    await handler(
      makeReq({ origin: 'https://civitai.com', body: { ...pageBody(), mountId: 'mount_x' } }),
      badMount
    );
    expect(badMount._status).toBe(400);
    expect(mockTokenService.sign).not.toHaveBeenCalled();

    mockTokenService.sign.mockClear();
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue(MODEL_INSTALL);
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['models:read:self'],
      revokedAt: null,
    });
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: { ...modelBody(), runningVersionSha: 'abc123', mountId },
      }),
      res
    );
    expect(res._status).toBe(200);
    expect(mockTokenService.sign.mock.calls[0][0].runningVersionSha).toBeUndefined();
    expect(mockTokenService.sign.mock.calls[0][0].mountId).toBeUndefined();
  });

  it('PAGE-ONLY LAUNCH GATE: a NON-MOD can still mint a page token (launch belt must NOT hide page apps)', async () => {
    // The page-only launch gate restricts the PUBLIC to launch (page) slots —
    // it must NOT block the page path itself (that would defeat the purpose).
    // app.page IS a launch slot, so a non-mod with both page flags on mints a
    // page token exactly like a mod. (Flag the non-mod ON to model the launch
    // segment-widen; otherwise the appBlocks/appBlocksPages gates would 403
    // first, masking the launch-belt behaviour under test.)
    const NON_MOD = { user: { id: 7, isModerator: false, bannedAt: null } } as any;
    mockSession.value = NON_MOD;
    (mockFlags.getFeatureFlags as any).mockImplementation(() => ({
      appBlocks: true,
      appBlocksModelSlots: true,
      appBlocksPages: true,
    }));
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(
      PAGE_BLOCK(['apps:storage:read', 'apps:storage:write'])
    );
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
    // 200 — the launch belt passes for a page slot regardless of mod status.
    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
  });

  // BOUNDED-TIPPING: social:tip:self + buzz:read:self are NO LONGER page-forbidden
  // (PAGE_FORBIDDEN_SCOPES is now empty). Tipping is bounded by per-tip +
  // per-user-daily caps in /api/v1/blocks/tip, which made it page-safe. A page
  // manifest declaring these scopes now MINTS end-to-end (given the user's
  // consent grant — they're consent-gated, not exempt) rather than 403'ing.
  it.each([['buzz:read:self'], ['social:tip:self']])(
    'now MINTS a page token carrying the (bounded) scope %s (no longer page-forbidden)',
    async (scope) => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: [scope],
        revokedAt: null,
      });
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(
        PAGE_BLOCK([scope], [scope], MONEY_BITS)
      );
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
      // No page-hard-rule 403 — the token is signed and carries the scope.
      expect(res._status).toBe(200);
      expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
      expect(mockTokenService.sign.mock.calls[0][0].scopes).toContain(scope);
    }
  );

  it('MINTS a page token declaring BOTH social:tip:self + buzz:read:self (end-to-end)', async () => {
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['social:tip:self', 'buzz:read:self'],
      revokedAt: null,
    });
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(
      PAGE_BLOCK(
        ['social:tip:self', 'buzz:read:self'],
        ['social:tip:self', 'buzz:read:self'],
        MONEY_BITS
      )
    );
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
    expect(res._status).toBe(200);
    const signArg = mockTokenService.sign.mock.calls[0][0];
    expect(signArg.scopes).toEqual(expect.arrayContaining(['social:tip:self', 'buzz:read:self']));
  });

  it('is flag-gated on appBlocksPages (appBlocks alone is not enough → 403, no token)', async () => {
    (mockFlags.getFeatureFlags as any).mockImplementation(() => ({
      appBlocks: true,
      appBlocksModelSlots: true,
      appBlocksPages: false,
    }));
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BLOCK(['apps:storage:read']));
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
    expect(res._status).toBe(403);
    expect(mockBlockRegistry.resolvePageBlock).not.toHaveBeenCalled();
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('404s (no token) for an unapproved / unknown page app (resolvePageBlock → null)', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(null);
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
    expect(res._status).toBe(404);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('treats a synthetic ephemeral-<slug> page instance id as non-approved → 404 when the dev-tunnel gate does not apply', async () => {
    // A synthetic `ephemeral-<slug>` id never names a real approved AppBlock.id,
    // so `resolvePageBlock` yields null. Phase 2 then tries the author-own dev
    // mint, but here the dev-tunnel flags are OFF (this suite) so that branch
    // `continue`s → the SAME bare 404. (The author-own dev mint that DOES issue a
    // scoped token for the OWNER is covered by dev-tunnel-mint.test.ts.)
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(null);
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: {
          blockInstanceId: 'page_ephemeral-my-app',
          slotContext: { entityType: 'none', slotId: 'app.page' },
        },
      }),
      res
    );
    expect(res._status).toBe(404);
    // The synthetic id is passed through verbatim to the (null-yielding) lookup.
    expect(mockBlockRegistry.resolvePageBlock).toHaveBeenCalledWith('ephemeral-my-app', {
      db: 'write',
    });
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('rejects a page request whose instance id is not page_<appBlockId>', async () => {
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: {
          blockInstanceId: 'bki_smuggled',
          slotContext: { entityType: 'none', slotId: 'app.page' },
        },
      }),
      res
    );
    expect(res._status).toBe(400);
    expect(mockBlockRegistry.resolvePageBlock).not.toHaveBeenCalled();
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('rejects entityType=none with a non-page slot', async () => {
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: {
          blockInstanceId: 'page_apb_page',
          slotContext: { entityType: 'none', slotId: 'model.sidebar_top' },
        },
      }),
      res
    );
    expect(res._status).toBe(400);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  // ───────────────────────── W10 generation spend ──────────────────────────
  // A page can now mint an `ai:write:budgeted` token. The per-gen budget is
  // sourced from the approved manifest's `page.buzzBudgetPerGen`, clamped to
  // BUZZ_BUDGET_CAP (5000), defaulted to BUZZ_BUDGET_DEFAULT (1000) when absent.
  // (The user must have GRANTED ai:write:budgeted — consent — for it to be
  // signed; we mock that grant in each case.)
  describe('W10 generation-spend budget (ai:write:budgeted)', () => {
    beforeEach(() => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: ['ai:write:budgeted'],
        revokedAt: null,
      });
    });

    it('mints with buzzBudget === manifest page.buzzBudgetPerGen', async () => {
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(200));
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.scopes).toEqual(['ai:write:budgeted']);
      expect(signArg.buzzBudget).toBe(200);
      // ctx is still the bare page ctx — no modelId.
      expect(signArg.ctx).toEqual({ slotId: 'app.page', entityType: 'none' });
    });

    // 6301 overshoots the cap without being a multiple of it; 5000 and 5001 are the
    // boundary either side.
    it.each([
      [5000, 5000],
      [5001, 5000],
      [6301, 5000],
    ])('a manifest budget of %i mints buzzBudget %i (cap 5000)', async (declared, minted) => {
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(declared));
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.buzzBudget).toBe(minted);
      // The response reports the signed budget, for the host to forward.
      expect(res._body.buzzBudget).toBe(minted);
    });

    it('falls back to BUZZ_BUDGET_DEFAULT (1000) when the manifest omits a budget', async () => {
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(undefined));
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.buzzBudget).toBe(1000);
    });

    it('422 INVALID_BUZZ_BUDGET when the manifest declares a <= 0 budget (fail-closed, no silent default)', async () => {
      // An explicit non-positive manifest budget is a HARD ERROR — the mint
      // does NOT silently coerce it to the default. (Belt-and-suspenders: the
      // manifest validator also rejects a <=0 page.buzzBudgetPerGen at publish
      // time — unit-covered in the validator test — so this should be
      // unreachable in practice, but the mint stays fail-closed regardless.)
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(0));
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(422);
      expect(res._body.error).toBe('INVALID_BUZZ_BUDGET');
      expect(mockTokenService.sign).not.toHaveBeenCalled();
    });

    it('clamps to default when the manifest budget is a non-number (no 422)', async () => {
      // A non-number page.buzzBudgetPerGen (validator should have rejected it,
      // but be defensive) → settings stay empty → DEFAULT budget, not 422.
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(
        PAGE_BUDGET_BLOCK('200' as unknown as number)
      );
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.buzzBudget).toBe(1000);
    });

    // ── Audit should-fix: integer enforcement in resolveBuzzBudget ──────────
    // A fractional manifest budget reaches the mint as a finite number (the
    // pageSettings mapper only filters non-finite/non-number), so the integer
    // guard in resolveBuzzBudget is what stops a fractional Buzz budget. It
    // must DEFAULT (1000), not pass 12.5 through.
    it('a fractional manifest budget (12.5) → integer default (1000), never a fractional budget', async () => {
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(12.5));
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.buzzBudget).toBe(1000);
      expect(Number.isInteger(signArg.buzzBudget)).toBe(true);
    });

    it('an Infinity manifest budget → default (1000), not an unbounded budget', async () => {
      // Infinity is filtered by the pageSettings mapper (Number.isFinite false)
      // → empty settings → resolveBuzzBudget default. Belt: even if it reached
      // resolveBuzzBudget, Number.isInteger(Infinity) is false → default.
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(Infinity));
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.buzzBudget).toBe(1000);
    });

    it('a NaN manifest budget → default (1000), not a poisoned budget', async () => {
      // NaN is a `number` but Number.isFinite(NaN) is false → filtered by the
      // pageSettings mapper → empty settings → resolveBuzzBudget default. Belt:
      // even if it reached resolveBuzzBudget, Number.isInteger(NaN) is false →
      // default. Locks the third leg of the Number.isInteger guard (fractional /
      // Infinity / NaN) — without it a NaN budget could short-circuit the
      // downstream `buzzBudget <= 0` comparisons (NaN comparisons are always
      // false) and slip a non-numeric budget into the signed token.
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(NaN));
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.buzzBudget).toBe(1000);
      expect(Number.isInteger(signArg.buzzBudget)).toBe(true);
    });

    it('a negative INTEGER manifest budget (-50) reaching the mint → 422 (fail-closed, no silent default)', async () => {
      // A negative integer is a finite number → mapped into settings → reaches
      // resolveBuzzBudget as an integer → candidate <= 0 → 0 sentinel → 422.
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(-50));
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(422);
      expect(res._body.error).toBe('INVALID_BUZZ_BUDGET');
      expect(mockTokenService.sign).not.toHaveBeenCalled();
    });
  });

  // BOUNDED-TIPPING: a MIXED manifest [ai:write:budgeted, social:tip:self] now
  // MINTS both scopes — both are bounded spend (gen by buzzBudget + daily cap,
  // tip by per-tip + daily cap), so neither is page-forbidden. (Previously this
  // was a hard 403 because tipping was categorically forbidden for pages.)
  it('MIXED manifest [ai:write:budgeted, social:tip:self] now MINTS both (both bounded)', async () => {
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['ai:write:budgeted', 'social:tip:self'],
      revokedAt: null,
    });
    mockBlockRegistry.resolvePageBlock.mockResolvedValue({
      appBlock: {
        id: 'apb_page',
        blockId: 'hello-page',
        appId: 'appblk-hello-page',
        status: 'approved',
        currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
        manifest: {
          scopes: ['ai:write:budgeted', 'social:tip:self'],
          page: { path: '/', title: 'Hello' },
        },
        approvedScopes: ['ai:write:budgeted', 'social:tip:self'],
        app: { allowedScopes: MONEY_BITS },
      },
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

    expect(res._status).toBe(200);
    const signArg = mockTokenService.sign.mock.calls[0][0];
    expect(signArg.scopes).toEqual(
      expect.arrayContaining(['ai:write:budgeted', 'social:tip:self'])
    );
    // Generation budget still resolves (default 1000) since the page manifest
    // omits page.buzzBudgetPerGen.
    expect(signArg.buzzBudget).toBe(1000);
  });

  // ── MODEL_INSTALL positive regression: the path the integer-enforcement fix
  // most needs to leave untouched. A valid integer install budget mints
  // verbatim (clamped only by the cap). ────────────────────────────────────
  it('MODEL path regression: settings.buzz_budget_per_gen=200 + ai:write:budgeted → buzzBudget===200', async () => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...MODEL_INSTALL,
      settings: { buzz_budget_per_gen: 200 },
      appBlock: {
        ...MODEL_INSTALL.appBlock,
        manifest: { scopes: ['ai:write:budgeted'] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 1n << 15n /* AIServicesWrite */ },
      },
    });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['ai:write:budgeted'],
      revokedAt: null,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);

    expect(res._status).toBe(200);
    expect(mockBlockRegistry.resolvePageBlock).not.toHaveBeenCalled();
    const signArg = mockTokenService.sign.mock.calls[0][0];
    expect(signArg.buzzBudget).toBe(200);
    // Model ctx stays byte-identical: { modelId, slotId }, no entityType.
    expect(signArg.ctx).toEqual({ modelId: 12345, slotId: 'model.sidebar_top' });
  });

  it.each([
    [{ buzz_budget_per_gen: 5000 }, 5000],
    [{ buzz_budget_per_gen: 5001 }, 5000],
    [{ buzz_budget_per_gen: 6301 }, 5000],
    [{}, 1000],
  ])('MODEL path: install settings %j mint buzzBudget %i', async (settings, minted) => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...MODEL_INSTALL,
      settings,
      appBlock: {
        ...MODEL_INSTALL.appBlock,
        manifest: { scopes: ['ai:write:budgeted'] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 1n << 15n /* AIServicesWrite */ },
      },
    });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['ai:write:budgeted'],
      revokedAt: null,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);

    expect(res._status).toBe(200);
    expect(mockTokenService.sign.mock.calls[0][0].buzzBudget).toBe(minted);
    expect(res._body.buzzBudget).toBe(minted);
  });

  // The install setting is private unless the manifest lists it as public, so the
  // host cannot read it: the response is the only way the host learns what was signed.
  it('MODEL path: the response reports the budget signed from a PRIVATE install setting', async () => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...MODEL_INSTALL,
      settings: { buzz_budget_per_gen: 53 },
      appBlock: {
        ...MODEL_INSTALL.appBlock,
        manifest: { scopes: ['ai:write:budgeted'] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 1n << 15n /* AIServicesWrite */ },
      },
    });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['ai:write:budgeted'],
      revokedAt: null,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);

    expect(res._status).toBe(200);
    expect(mockTokenService.sign.mock.calls[0][0].buzzBudget).toBe(53);
    expect(res._body.buzzBudget).toBe(53);
  });

  it('MODEL path: the response reports no budget when the spend scope was not signed', async () => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...MODEL_INSTALL,
      settings: { buzz_budget_per_gen: 53 },
      appBlock: {
        ...MODEL_INSTALL.appBlock,
        manifest: { scopes: ['ai:write:budgeted'] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 1n << 15n /* AIServicesWrite */ },
      },
    });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue(null);
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);

    expect(res._status).toBe(200);
    expect(mockTokenService.sign.mock.calls[0][0].scopes).not.toContain('ai:write:budgeted');
    expect(mockTokenService.sign.mock.calls[0][0].buzzBudget).toBeUndefined();
    expect(res._body.buzzBudget).toBeUndefined();
  });

  // The integer guard covers the MODEL-slot path too (both paths share
  // resolveBuzzBudget): a model slot can never carry a fractional Buzz budget.
  it('MODEL path: a fractional install budget (12.5) falls back to the default', async () => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...MODEL_INSTALL,
      settings: { buzz_budget_per_gen: 12.5 },
      appBlock: {
        ...MODEL_INSTALL.appBlock,
        manifest: { scopes: ['ai:write:budgeted'] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 1n << 15n /* AIServicesWrite */ },
      },
    });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['ai:write:budgeted'],
      revokedAt: null,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);

    expect(res._status).toBe(200);
    const signArg = mockTokenService.sign.mock.calls[0][0];
    expect(signArg.buzzBudget).toBe(1000);
    expect(Number.isInteger(signArg.buzzBudget)).toBe(true);
  });

  // ── Anon page mint: when the pages flag is widened to the public (anon passes
  // both gates), the consent-gated `ai:write:budgeted` scope is STRIPPED from
  // the anon token — an anon viewer can never mint a spend-capable page token.
  // Mirrors the model-path anon-strip in index.test.ts. (Today the flag is
  // mod-only so anon is 403'd at the gate — this proves the strip is the belt
  // that keeps anon safe IF the flag is ever widened.)
  it('anon page mint (flag public): ai:write:budgeted is STRIPPED, not signed', async () => {
    (mockFlags.getFeatureFlags as any).mockImplementation(() => ({
      appBlocks: true,
      appBlocksModelSlots: true,
      appBlocksPages: true,
    }));
    mockSession.value = null; // anonymous — no grant ledger
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BUDGET_BLOCK(200));
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

    expect(res._status).toBe(200);
    const signArg = mockTokenService.sign.mock.calls[0][0];
    // SECURITY INVARIANT: no money scope in an anon token. ai:write:budgeted is
    // consent-gated, so it is withheld for anon → the anon page token carries
    // NO spend scope and NO buzzBudget.
    expect(signArg.scopes).not.toContain('ai:write:budgeted');
    expect(signArg.buzzBudget).toBeUndefined();
    expect(signArg.userId).toBeNull();
  });

  it('anon page mint: response `scopes` is the signed exempt subset, not [] and not the manifest', async () => {
    // Exempt + gated, so the signed set is NON-EMPTY and differs from the declared
    // set — an empty-vs-empty comparison cannot tell a correct response from a
    // hardcoded `scopes: []`.
    (mockFlags.getFeatureFlags as any).mockImplementation(() => ({
      appBlocks: true,
      appBlocksModelSlots: true,
      appBlocksPages: true,
    }));
    mockSession.value = null;
    const block = PAGE_BUDGET_BLOCK();
    const declared = ['apps:storage:read', 'apps:storage:publish'];
    mockBlockRegistry.resolvePageBlock.mockResolvedValue({
      ...block,
      appBlock: {
        ...block.appBlock,
        manifest: { ...block.appBlock.manifest, scopes: declared },
        approvedScopes: declared,
      },
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

    expect(res._status).toBe(200);
    const signArg = mockTokenService.sign.mock.calls[0][0];
    expect(signArg.scopes).toEqual(['apps:storage:read']);
    expect(res._body.scopes).toEqual(['apps:storage:read']);
    expect(res._body.missingScopes).toEqual([]);
    expect(res._body.needsConsent).toBe(false);
  });

  it('BYTE-IDENTICAL model path: ctx is exactly { modelId, slotId } (no entityType) for generate-from-model', async () => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue(MODEL_INSTALL);
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['models:read:self'],
      revokedAt: null,
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);

    expect(res._status).toBe(200);
    expect(mockBlockRegistry.resolvePageBlock).not.toHaveBeenCalled();
    const signArg = mockTokenService.sign.mock.calls[0][0];
    // The model ctx MUST be byte-identical to pre-W10: { modelId, slotId } only.
    expect(signArg.ctx).toEqual({ modelId: 12345, slotId: 'model.sidebar_top' });
    expect('entityType' in signArg.ctx).toBe(false);
    expect(signArg.scopes).toEqual(['models:read:self']);
    expect(signArg.blockInstanceId).toBe('bki_x');
  });

  // ── #3090 read-split PROOF: collections:read:private is CONSENT-GATED, while
  // collections:read:self is CONSENT-EXEMPT. Driven through the REAL mint handler
  // (partitionByConsent + getGrantedScopes over the mocked appUserScopeGrant) so
  // the consent surfacing + carry is proven end-to-end — the exact thing #3090
  // showed can silently fail. ────────────────────────────────────────────────
  describe('collections read split — consent gating (#3090 proof)', () => {
    const PAGE_COLLECTIONS_BLOCK = () =>
      PAGE_BLOCK(
        ['collections:read:self', 'collections:read:private'],
        ['collections:read:self', 'collections:read:private'],
        0n // both are SKIP_OAUTH_CHECK → allowedScopes irrelevant
      );

    it('NO grant: token OMITS read:private (exempt read:self still mints); needsConsent surfaces it', async () => {
      // User has consented to NOTHING for this app.
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: [],
        revokedAt: null,
      });
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_COLLECTIONS_BLOCK());
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      // read:self is CONSENT-EXEMPT → always carried.
      expect(signArg.scopes).toContain('collections:read:self');
      // read:private is CONSENT-GATED → WITHHELD without a grant (the #3090 point).
      expect(signArg.scopes).not.toContain('collections:read:private');
      // …and surfaced to the host as needing consent.
      expect(res._body.needsConsent).toBe(true);
      expect(res._body.missingScopes).toContain('collections:read:private');
      expect(res._body.missingScopes).not.toContain('collections:read:self');
    });

    it('WITH grant: token CARRIES read:private; needsConsent is false', async () => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: ['collections:read:private'],
        revokedAt: null,
      });
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_COLLECTIONS_BLOCK());
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.scopes).toEqual(
        expect.arrayContaining(['collections:read:self', 'collections:read:private'])
      );
      expect(res._body.needsConsent).toBe(false);
      expect(res._body.missingScopes).toEqual([]);
    });
  });

  // ── posts:write:self — the SURVIVES-INTO-A-MINTED-TOKEN proof. ────────────
  //
  // 🔴 THIS IS THE ONE PROPERTY THAT FAILS SILENTLY AND LOOKS CORRECT WHILE IT
  // DOES. A scope that is neither consent-EXEMPT nor consent-PROMPTED is STRIPPED
  // at mint with no signal: the runtime looks right, the manifest looks right,
  // the schema looks right, and every op 403s on a scope the app "has". A
  // constants-level test cannot see it — the strip happens in the mint handler —
  // so this is driven through the REAL handler, exactly as the #3090 pair above.
  //
  // ⚠️ The OAuth bit matters HERE and nowhere else in this describe: unlike the
  // collections scopes (SKIP_OAUTH_CHECK), `posts:write:self` maps to a REAL bit
  // (`TokenScope.MediaWrite`), so the fixture must grant it or the mint refuses
  // for an unrelated reason and the consent claim goes untested.
  describe('viewerImage (BLOCK_INIT.viewer.image) — rides the SIGNED user:read:self', () => {
    // TokenScope.UserRead = 1 << 0. The avatar is keyed on the scopes the token was
    // SIGNED with (after consent), never the requested set: a viewer who has not
    // granted user:read:self must not have their avatar handed to the app.
    const USER_READ_BIT = 1n << 0n;
    const PAGE_VIEWER_BLOCK = () =>
      PAGE_BLOCK(['user:read:self'], ['user:read:self'], USER_READ_BIT);
    const xAvatar = {
      image: null,
      profilePicture: { url: 'key-x-avatar', nsfwLevel: 8, ingestion: 'Scanned' },
    };

    it('NO grant: the key is ABSENT and the avatar is never read', async () => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: [],
        revokedAt: null,
      });
      dbMock.dbRead.user.findUnique.mockResolvedValue(xAvatar);
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_VIEWER_BLOCK());
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      expect(mockTokenService.sign.mock.calls[0][0].scopes).not.toContain('user:read:self');
      expect(res._body.missingScopes).toContain('user:read:self');
      expect('viewerImage' in res._body).toBe(false);
      expect(JSON.stringify(res._body)).not.toContain('key-x-avatar');
    });

    it('WITH grant: the avatar is judged against the token ceiling (X on an SFW host → withheld)', async () => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: ['user:read:self'],
        revokedAt: null,
      });
      dbMock.dbRead.user.findUnique.mockResolvedValue(xAvatar);
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_VIEWER_BLOCK());
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      expect(mockTokenService.sign.mock.calls[0][0].scopes).toContain('user:read:self');
      expect(res._body.viewerImage).toEqual({ restricted: true });
      expect(JSON.stringify(res._body)).not.toContain('key-x-avatar');
    });

    it('WITH grant, no avatar: the key is present and null', async () => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: ['user:read:self'],
        revokedAt: null,
      });
      dbMock.dbRead.user.findUnique.mockResolvedValue({ image: null, profilePicture: null });
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_VIEWER_BLOCK());
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      expect(res._body.viewerImage).toBeNull();
    });
  });

  describe('posts:write:self — consent-PROMPTED, and it reaches the token', () => {
    // TokenScope.MediaWrite = 1 << 6; TokenScope.ModelsRead = 1 << 2. BOTH must be
    // in the fixture's ceiling: the mint validates the WHOLE manifest scope set
    // against it, so granting only MediaWrite 403s the request on `models:read:self`
    // and the consent claim below would go untested behind an unrelated refusal.
    const MEDIA_WRITE_BIT = 1n << 6n;
    const MODELS_READ_BIT = 1n << 2n;
    const PAGE_POST_BLOCK = () =>
      PAGE_BLOCK(
        ['models:read:self', 'posts:write:self'],
        ['models:read:self', 'posts:write:self'],
        MEDIA_WRITE_BIT | MODELS_READ_BIT
      );

    it('NO grant: the token OMITS it and the host is told it needs consent', async () => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: [],
        revokedAt: null,
      });
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_POST_BLOCK());
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.scopes).not.toContain('posts:write:self');
      // 🔴 WITHHELD **WITH A SIGNAL**, not silently. `needsConsent` is what drives
      // the host's re-consent flow; without it the app is simply broken with no
      // way for anyone to find out why.
      expect(res._body.needsConsent).toBe(true);
      expect(res._body.missingScopes).toContain('posts:write:self');
      // The consent-exempt scope beside it still mints — proving the withhold is
      // per-scope and did not just break the whole mint.
      expect(signArg.scopes).toContain('models:read:self');
    });

    it('WITH grant: the token CARRIES it end-to-end', async () => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: ['posts:write:self'],
        revokedAt: null,
      });
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_POST_BLOCK());
      const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
      const res = makeRes();
      await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

      expect(res._status).toBe(200);
      const signArg = mockTokenService.sign.mock.calls[0][0];
      expect(signArg.scopes).toEqual(
        expect.arrayContaining(['models:read:self', 'posts:write:self'])
      );
      expect(res._body.needsConsent).toBe(false);
      expect(res._body.missingScopes).toEqual([]);
    });
  });
});

// ───────────────────────────────────────────────────────────────────────────
// DEPLOY-GATE (generic, all app-blocks): the run-mint must REFUSE to mint a
// production run token for an APPROVED app that has never SUCCESSFULLY deployed
// its <slug>.<APPS_DOMAIN> origin (currentVersionDeployedAt IS NULL) — otherwise
// the block renders a bare 404. It must ALLOW an app that has deployed at least
// once, INCLUDING while a NEW version is re-building (the old version keeps
// serving, so the timestamp stays non-null). Applies to BOTH the stateless page
// mint (resolvePageBlock) and the model-slot mint (resolveBlockInstance) since
// they share the single gate. The mod-preview / dev-tunnel ephemeral sandbox
// mint is a SEPARATE flow (status:'ephemeral', returns earlier) — unaffected.
// ───────────────────────────────────────────────────────────────────────────
describe('POST /api/v1/block-tokens — DEPLOY-GATE (never-deployed refusal)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.value = MOD;
    mockBlockRegistry.resolveBlockInstance.mockReset();
    mockBlockRegistry.resolvePageBlock.mockReset();
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['apps:storage:read', 'apps:storage:write'],
      revokedAt: null,
    });
    mockRedis.incrBy.mockResolvedValue(1);
    mockTokenService.checkRateLimit.mockResolvedValue(true);
    (mockFlags.getFeatureFlags as any).mockImplementation(
      ({ user }: { user?: { isModerator?: boolean } }) => ({
        appBlocks: !!user?.isModerator,
        appBlocksModelSlots: !!user?.isModerator,
        appBlocksPages: !!user?.isModerator,
      })
    );
  });

  // A PAGE_BLOCK variant with an explicit currentVersionDeployedAt override.
  const pageBlockWithDeploy = (deployedAt: Date | null) => {
    const base = PAGE_BLOCK(['apps:storage:read', 'apps:storage:write']);
    return { appBlock: { ...base.appBlock, currentVersionDeployedAt: deployedAt } };
  };

  it('REFUSES (409, no token) a page mint for an approved app that has NEVER deployed (currentVersionDeployedAt=null)', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(pageBlockWithDeploy(null));
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
    expect(res._status).toBe(409);
    expect((res._body as { error: string }).error).toMatch(/not yet deployed/i);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('ALLOWS (200) a page mint once the app has deployed at least once', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(
      pageBlockWithDeploy(new Date('2026-01-01T00:00:00Z'))
    );
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
  });

  it('ALLOWS (200) a RE-DEPLOYING app — a non-null timestamp survives while a NEW version rebuilds, so it keeps minting', async () => {
    // "Re-deploying" is indistinguishable at the gate from "deployed": the app
    // has a prior successful deploy (timestamp set) and the build-callback leaves
    // it UNCHANGED during the rebuild, so the old version keeps serving + minting.
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(
      pageBlockWithDeploy(new Date('2025-06-01T00:00:00Z'))
    );
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
  });

  it('REFUSES (409, no token) a MODEL-SLOT mint for a never-deployed app (same shared gate)', async () => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...MODEL_INSTALL,
      appBlock: { ...MODEL_INSTALL.appBlock, currentVersionDeployedAt: null },
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);
    expect(res._status).toBe(409);
    expect((res._body as { error: string }).error).toMatch(/not yet deployed/i);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('ALLOWS (200) a MODEL-SLOT mint for a deployed app', async () => {
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...MODEL_INSTALL,
      appBlock: {
        ...MODEL_INSTALL.appBlock,
        currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);
    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// APPROVED-SCOPE SNAPSHOT GATE — the zero-scope app must MINT, the
// nothing-approved app must still 403.
//
// An app whose manifest declares `"scopes": []` is a legitimate, fully
// approvable app: it asks for no capabilities and its approved snapshot is
// therefore legitimately empty. The mint used to reject `approvedScopes.size
// === 0` unconditionally, so such an app could never obtain a token at all and
// its run page rendered the "Couldn't authenticate this app" fallback (a 403 is
// terminal for the client's mint retry, so it failed instantly and forever).
//
// That contradicted the mint's own documented intent one screen above the gate:
// filtering to an EMPTY scope set is supposed to sign a valid ZERO-scope token,
// because "a useless-but-valid token is the right graceful outcome, not a 403".
//
// The fail-closed case the gate exists for — a manifest that DOES declare
// capability-bearing scopes against an empty approved snapshot — must keep
// 403ing. That is the invariant these tests pin in both directions.
// ───────────────────────────────────────────────────────────────────────────
describe('POST /api/v1/block-tokens — approved-scope snapshot gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.value = MOD;
    mockBlockRegistry.resolveBlockInstance.mockReset();
    mockBlockRegistry.resolvePageBlock.mockReset();
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['apps:storage:read', 'apps:storage:write'],
      revokedAt: null,
    });
    mockRedis.incrBy.mockResolvedValue(1);
    mockTokenService.checkRateLimit.mockResolvedValue(true);
    (mockFlags.getFeatureFlags as any).mockImplementation(
      ({ user }: { user?: { isModerator?: boolean } }) => ({
        appBlocks: !!user?.isModerator,
        appBlocksModelSlots: !!user?.isModerator,
        appBlocksPages: !!user?.isModerator,
      })
    );
  });

  // REGRESSION (the bug): manifest `scopes: []` ⇒ approved snapshot `[]`.
  // Nothing is being withheld and nothing is unapproved — the app simply wants
  // no capabilities — so the mint must succeed and sign an empty scope array.
  it('MINTS (200) a zero-scope token for an approved app whose manifest declares scopes: []', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BLOCK([], [], 0n));
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
    const signArg = mockTokenService.sign.mock.calls[0][0];
    // A VALID token that grants nothing: every scope-gated endpoint still fails
    // closed at the runtime scope gate because the claim is empty.
    expect(signArg.scopes).toEqual([]);
    expect(signArg.ctx).toEqual({ slotId: 'app.page', entityType: 'none' });
    expect(signArg.buzzBudget).toBeUndefined();
    // Nothing was withheld, so the host must NOT be told to prompt for consent.
    expect(res._body.needsConsent).toBe(false);
    expect(res._body.missingScopes).toEqual([]);
  });

  // The SECOND producer of `knownManifestScopes.length === 0`, and the one the
  // graceful-deprecation block above the gate exists for: a manifest that
  // declares only scopes that have since been RETIRED. `catalog:read` is a real
  // retired scope (dropped when catalog reads moved to "any valid block token"),
  // so it survives in an old approved manifest but no longer passes
  // `isKnownBlockScope` — it is filtered out, leaving an empty known set. Before
  // this fix that whole class of app was unmintable: retiring a scope silently
  // bricked every block whose manifest named only that scope.
  it('MINTS (200) when the manifest declares ONLY retired scopes (deprecation path)', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BLOCK(['catalog:read'], [], 0n));
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
    // The retired scope is DROPPED, not carried into the token.
    expect(mockTokenService.sign.mock.calls[0][0].scopes).toEqual([]);
  });

  // Same for the MODEL-slot path — the gate is shared, so the fix must not be
  // page-only.
  it('MINTS (200) a zero-scope token on the MODEL-slot path too (shared gate)', async () => {
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: [],
      revokedAt: null,
    });
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      ...MODEL_INSTALL,
      appBlock: {
        ...MODEL_INSTALL.appBlock,
        manifest: { scopes: [] },
        approvedScopes: [],
        app: { allowedScopes: 0n },
      },
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: modelBody() }), res);

    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
    expect(mockTokenService.sign.mock.calls[0][0].scopes).toEqual([]);
  });

  // FAIL-CLOSED (the invariant the gate exists for, and which the fix must not
  // break): the manifest DOES declare a capability-bearing scope but the
  // approved snapshot is empty ⇒ nothing about that scope was ever approved, so
  // the mint must refuse. This case passes before AND after the fix — it is an
  // invariant guard, not regression coverage.
  it('still 403s (no token) when the manifest DECLARES a scope but the approved snapshot is EMPTY', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(PAGE_BLOCK(['apps:storage:read'], [], 0n));
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

    expect(res._status).toBe(403);
    expect((res._body as { error: string }).error).toBe('block has no approved scopes');
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  // Adjacent fail-closed direction, unchanged by the fix: a NON-empty approved
  // snapshot that does not cover a declared scope is caught by the intersection
  // check immediately after the gate above.
  it('still 403s (no token) when a declared scope is absent from a NON-empty approved snapshot', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(
      PAGE_BLOCK(['apps:storage:read', 'apps:storage:write'], ['apps:storage:read'], 0n)
    );
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);

    expect(res._status).toBe(403);
    expect((res._body as { error: string }).error).toBe(
      'block manifest carries scopes outside the approved snapshot'
    );
    expect((res._body as { rejected: string[] }).rejected).toEqual(['apps:storage:write']);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Dev-tunnel preview of an APPROVED page app (civitai#2989 Decision 1): a tunnel
// preview's token carries no document-store scopes, whatever the app's approval
// state. An approved app resolves through `resolvePageBlock`, so neither tunnel
// branch runs; the dev-tunnel host marks its request `devTunnel: true` and the
// ordinary page mint strips the whole `apps:storage*` family. The control arm is
// the SAME request without the flag (what `/apps/run/<slug>` sends).
// ───────────────────────────────────────────────────────────────────────────
describe('POST /api/v1/block-tokens — approved page app previewed through the dev tunnel', () => {
  // All six document-store scopes, pinned literally rather than derived from
  // APP_STORAGE_SCOPES, so a change to that family shows up here as a diff.
  const STORAGE = [
    'apps:storage',
    'apps:storage:publish',
    'apps:storage:read',
    'apps:storage:write',
    'apps:storage:shared:read',
    'apps:storage:shared:write',
  ];
  // Two non-storage scopes that must survive the strip untouched.
  const OTHERS = ['buzz:read:self', 'social:tip:self'];
  const DECLARED = [...STORAGE, ...OTHERS];

  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.value = MOD;
    mockBlockRegistry.resolveBlockInstance.mockReset();
    mockBlockRegistry.resolvePageBlock.mockReset();
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(
      PAGE_BLOCK(DECLARED, DECLARED, MONEY_BITS)
    );
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    // The owner has granted everything consent-gated, so nothing is withheld for
    // consent and the only thing that can remove a scope is the tunnel strip.
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: [...OTHERS, 'apps:storage:publish'],
      revokedAt: null,
    });
    mockRedis.incrBy.mockResolvedValue(1);
    mockTokenService.checkRateLimit.mockResolvedValue(true);
    (mockFlags.getFeatureFlags as any).mockImplementation(
      ({ user }: { user?: { isModerator?: boolean } }) => ({
        appBlocks: !!user?.isModerator,
        appBlocksModelSlots: !!user?.isModerator,
        appBlocksPages: !!user?.isModerator,
      })
    );
  });

  async function mint(body: Record<string, unknown>) {
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body }), res);
    return res;
  }

  it('devTunnel: true → the token carries NO document-store scope and keeps every other scope', async () => {
    const res = await mint({ ...pageBody(), devTunnel: true });
    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
    const signed = mockTokenService.sign.mock.calls[0][0].scopes;
    expect(signed).toEqual(OTHERS);
    // The plaintext mirror the host forwards in BLOCK_INIT agrees with the token.
    expect(res._body.scopes).toEqual(OTHERS);
    // Still the ordinary approved-page token (real ids), not a dev token.
    expect(mockTokenService.sign.mock.calls[0][0].appBlockId).toBe('apb_page');
    expect(mockTokenService.sign.mock.calls[0][0].dev).toBeUndefined();
  });

  it('CONTROL — the same request WITHOUT the flag (the /apps/run path) still carries all six', async () => {
    const res = await mint(pageBody());
    expect(res._status).toBe(200);
    expect(mockTokenService.sign.mock.calls[0][0].scopes).toEqual(DECLARED);
    expect(res._body.scopes).toEqual(DECLARED);
  });

  it('a tunnel preview is never prompted to consent to a storage scope it will not be given', async () => {
    // apps:storage:publish is consent-gated; without a grant the run path withholds
    // it and asks for consent. The tunnel preview must not ask at all.
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: OTHERS,
      revokedAt: null,
    });
    const run = await mint(pageBody());
    expect(run._body.needsConsent).toBe(true);
    expect(run._body.missingScopes).toEqual(['apps:storage:publish']);

    vi.clearAllMocks();
    const tunnel = await mint({ ...pageBody(), devTunnel: true });
    expect(tunnel._status).toBe(200);
    expect(tunnel._body.needsConsent).toBe(false);
    expect(tunnel._body.missingScopes).toEqual([]);
    expect(tunnel._body.scopes).toEqual(OTHERS);
  });

  it('a non-boolean devTunnel is a 400, not a silent no-op', async () => {
    const res = await mint({ ...pageBody(), devTunnel: 'yes' });
    expect(res._status).toBe(400);
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });
});

/**
 * 🔴 THE PAGE (RUN) MINT FOLLOWS THE VIEWER'S BROWSING LEVEL. The run page shows a hidden state
 * for an R/X app the viewer's level excludes; a direct `page_<appBlockId>` mint must not hand
 * that viewer a token either. Refused with the same 403 shape as the host refusal.
 */
describe("POST /api/v1/block-tokens — page mint, R/X apps follow the viewer's browsing level", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBlockRegistry.resolvePageBlock.mockReset();
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['apps:storage:read', 'apps:storage:write'],
      revokedAt: null,
    });
    mockRedis.incrBy.mockResolvedValue(1);
    mockTokenService.checkRateLimit.mockResolvedValue(true);
    (mockFlags.getFeatureFlags as any).mockImplementation(() => ({
      appBlocks: true,
      appBlocksModelSlots: true,
      appBlocksPages: true,
      canViewNsfw: true,
    }));
  });

  const viewer = (browsingLevel: number) =>
    ({
      user: { id: 61, isModerator: false, bannedAt: null, showNsfw: true, browsingLevel },
    } as any);

  async function mintPage(rating: string, session: unknown) {
    const block = PAGE_BLOCK(['apps:storage:read', 'apps:storage:write']);
    mockBlockRegistry.resolvePageBlock.mockResolvedValue({
      ...block,
      appBlock: {
        ...block.appBlock,
        manifest: { ...block.appBlock.manifest, contentRating: rating },
      },
    });
    mockSession.value = session as any;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.red',
        headers: { host: 'civitai.red' },
        body: pageBody(),
      }),
      res
    );
    return res;
  }

  it.each([
    ['a PG-only viewer', viewer(1)],
    ['a signed-out viewer', null],
  ])('🔴 refuses an R app for %s on civitai.red — no token', async (_label, session) => {
    const res = await mintPage('r', session);
    expect(res._status).toBe(403);
    // THIS guard's refusal, not an earlier 403 (origin, flags) — which would pass vacuously.
    expect(res._body).toEqual({ error: 'This app is hidden by your browsing settings.' });
    expect(mockTokenService.sign).not.toHaveBeenCalled();
    expect(res._body).not.toHaveProperty('token');
    expect(res._body).not.toHaveProperty('scopes');
  });

  it('an R-enabled viewer gets a token for the R app', async () => {
    const res = await mintPage('r', viewer(7));
    expect(res._status).toBe(200);
    expect(res._body.token).toBe('jwt.signed.value');
  });

  it('🔴 X needs X: an R-enabled viewer is refused an X app', async () => {
    const res = await mintPage('x', viewer(7));
    expect(res._status).toBe(403);
    expect(res._body).toEqual({ error: 'This app is hidden by your browsing settings.' });
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('a PG-13 app still mints for a PG-only viewer (not gated by the level)', async () => {
    const res = await mintPage('pg13', viewer(1));
    expect(res._status).toBe(200);
  });
});

/**
 * 🔴 THE LISTING'S VISIBILITY LEVEL (`pageAppRunVisibleTo`), the same gate the run page applies.
 * Before it the mint checked only the block's approved status, so a hand-built `page_<id>`
 * request minted a token for an app whose listing was restricted to moderators, testers or
 * its owner. A refused viewer gets the SAME bare 404 an unknown app gets.
 */
describe("POST /api/v1/block-tokens — page mint, the listing's visibility level", () => {
  const OWNER_ID = 7401;
  const as = (id: number, isModerator = false) =>
    ({ user: { id, isModerator, bannedAt: null } } as any);

  function listingLevel(visibility: string | null) {
    mockDbWrite.$queryRaw.mockImplementation((async (query: { text?: string }) =>
      query?.text?.includes('SELECT al."visibility" FROM "app_listings" al')
        ? [{ visibility }]
        : []) as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockBlockRegistry.resolvePageBlock
      .mockReset()
      .mockResolvedValue(PAGE_BLOCK(['apps:storage:read', 'apps:storage:write']));
    mockDbWrite.$queryRaw.mockReset();
    mockDbWrite.appBlock.findUnique.mockReset().mockResolvedValue({
      id: 'apb_page',
      app: { userId: OWNER_ID },
      appListing: null,
    });
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['apps:storage:read', 'apps:storage:write'],
      revokedAt: null,
    });
    mockRedis.incrBy.mockResolvedValue(1);
    mockTokenService.checkRateLimit.mockResolvedValue(true);
    (mockFlags.getFeatureFlags as any).mockImplementation(() => ({
      appBlocks: true,
      appBlocksPages: true,
    }));
  });

  async function mint(session: unknown) {
    mockSession.value = session as any;
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(makeReq({ origin: 'https://civitai.com', body: pageBody() }), res);
    return res;
  }

  it.each([
    ['moderators', 'another signed-in user', as(7402)],
    ['moderators', 'a signed-out viewer', null],
    ['private', 'another signed-in user', as(7402)],
    ['private', 'a tester', as(77)],
    ['testers', 'a regular signed-in user', as(7402)],
  ])('🔴 a %s listing: no token for %s — the unknown-app 404', async (level, _who, session) => {
    listingLevel(level);
    const res = await mint(session);
    expect(res._status).toBe(404);
    expect(res._body).toEqual({ error: 'Page app not found' });
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it.each([
    ['private', 'its owner', as(OWNER_ID)],
    ['private', 'a moderator', as(7403, true)],
    ['moderators', 'a moderator', as(7403, true)],
    ['testers', 'a tester', as(77)],
    ['public', 'a regular signed-in user', as(7402)],
  ])('a %s listing mints for %s', async (level, _who, session) => {
    listingLevel(level);
    const res = await mint(session);
    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
  });

  it('an unset level, or no listing row, mints for a regular user as before', async () => {
    listingLevel(null);
    expect((await mint(as(7402)))._status).toBe(200);
    mockDbWrite.$queryRaw.mockResolvedValue([] as never);
    expect((await mint(as(7402)))._status).toBe(200);
  });

  it('🔴 a page_ id sent without entityType (the MODEL shape) gets no token — the gate cannot be routed around', async () => {
    // The model branch's `resolveBlockInstance` also resolves `page_` ids, but with no level
    // gate. Before this was refused, a stranger got a token for a private app this way.
    listingLevel('private');
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      source: 'page',
      modelId: 0,
      slotId: 'app.page',
      enabled: true,
      settings: {},
      installedByUserId: null,
      appBlock: PAGE_BLOCK(['apps:storage:read', 'apps:storage:write']).appBlock,
    });
    mockSession.value = as(7402);
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        origin: 'https://civitai.com',
        body: { blockInstanceId: 'page_apb_page', slotContext: { modelId: 1, slotId: 'app.page' } },
      }),
      res
    );
    expect(res._status).toBe(404);
    expect(res._body).toEqual({ error: 'Block install not found' });
    expect(mockBlockRegistry.resolveBlockInstance).not.toHaveBeenCalled();
    expect(mockTokenService.sign).not.toHaveBeenCalled();
  });

  it('reads the level for the requested app on the primary, like the resolve', async () => {
    const seen: Array<{ text?: string; values?: unknown[] }> = [];
    mockDbWrite.$queryRaw.mockImplementation((async (q: { text?: string; values?: unknown[] }) => {
      seen.push(q);
      return [];
    }) as never);
    await mint(as(7402));
    const read = seen.find((q) =>
      q.text?.includes('SELECT al."visibility" FROM "app_listings" al')
    );
    expect(read?.values).toEqual(['apb_page']);
  });
});
