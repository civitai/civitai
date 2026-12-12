import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as CivitaiAuth from '@civitai/auth';
import type * as FliptClientModule from '~/server/flipt/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { redisMock } from '~/__tests__/mocks/redis.mock';
const mockRedis = redisMock.redis;
redisMock.redis.incrBy.mockImplementation(async () => 1);
redisMock.redis.expire.mockImplementation(async () => true);
redisMock.redis.ttl.mockImplementation(async () => 60);
const mockDbWrite = dbMock.dbWrite;

/**
 * POST /api/v1/block-tokens for a manifest that opts into hub-minted OAuth
 * tokens (`auth: "oauth"`), behind APP_BLOCK_OAUTH_TOKENS_ENABLED.
 */

const { mockEnv, mockSession, mockTokenService, mockBlockRegistry, mockHub } = vi.hoisted(() => ({
  mockEnv: {
    NEXTAUTH_URL: 'https://civitai.com',
    TRPC_ORIGINS: [] as string[],
    BLOCK_TOKEN_PRIVATE_KEY: 'fake-private',
    BLOCK_TOKEN_PUBLIC_KEY: 'fake-public',
    APP_BLOCK_OAUTH_TOKENS_ENABLED: false,
    APP_DATA_SERVICE_PUBLIC_URL: undefined as string | undefined,
  },
  mockSession: { value: null as unknown },
  mockTokenService: {
    sign: vi.fn<(...args: any[]) => Promise<any>>(async () => ({
      token: 'jwt.signed.value',
      expiresAt: '2099-01-01T00:00:00Z',
      jti: 'j',
    })),
    checkRateLimit: vi.fn<(...args: any[]) => Promise<boolean>>(async () => true),
  },
  mockBlockRegistry: {
    resolveBlockInstance: vi.fn<(...args: any[]) => Promise<any>>(),
    resolvePageBlock: vi.fn<(...args: any[]) => Promise<any>>(),
    resolveDevPageBlockForAuthor: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
    resolveOwnedNonApprovedPageBlock: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
  },
  mockHub: {
    mintAppToken: vi.fn<(...args: any[]) => Promise<any>>(),
    syncOauthConsentFromGrant: vi.fn<(...args: any[]) => Promise<any>>(),
  },
}));

// The `app-data-writes-via-service` flag (the BLOCK_INIT.appData describe at the end). Unread by
// every other case here: with APP_DATA_SERVICE_PUBLIC_URL unset the mint never evaluates it.
const mockFlipt = vi.hoisted(() => ({
  on: true,
  read: vi.fn(),
  override: vi.fn((_flag: string): string | undefined => undefined),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClientModule>()),
  getFliptLocalOverride: mockFlipt.override,
  getFliptBoolean: mockFlipt.read,
}));

vi.mock('~/env/server', () => ({ env: mockEnv }));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (h: unknown) => h }));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () => mockSession.value),
}));
vi.mock('~/server/services/block-token.service', () => ({ BlockTokenService: mockTokenService }));
vi.mock('~/server/services/block-registry.service', () => ({
  BlockRegistry: mockBlockRegistry,
}));
vi.mock('~/server/utils/server-domain', () => ({
  getAllServerHosts: () => ['civitai.com'],
  getRequestDomainColor: () => undefined,
  isHostForColor: () => false,
  isMatureContentRating: () => false,
}));
vi.mock('~/server/services/feature-flags.service', () => ({
  getFeatureFlags: () => ({
    appBlocks: true,
    appBlocksModelSlots: true,
    appBlocksPages: true,
    canViewNsfw: false,
  }),
}));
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
}));
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  mintAppToken: mockHub.mintAppToken,
}));
vi.mock('~/server/services/blocks/oauth-consent-sync.service', () => ({
  syncOauthConsentFromGrant: mockHub.syncOauthConsentFromGrant,
  revokeOauthConsentForBlock: vi.fn(),
}));
// Needed only by the REAL consent mirror, which the last describe below swaps in via
// `vi.importActual` — the real module imports these at module scope.
vi.mock('~/server/http/orchestrator/api-key-spend', () => ({
  bustBuzzLimitCache: vi.fn(async () => undefined),
  deleteAuthSubject: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/orchestrator/civitai', () => ({
  invalidateCivitaiUser: vi.fn(async () => undefined),
  revokeCivitaiUserTokens: vi.fn(async () => undefined),
}));

function makeReq(body: unknown): NextApiRequest {
  return {
    method: 'POST',
    headers: { origin: 'https://civitai.com' },
    body,
    socket: { remoteAddress: '127.0.0.1' },
    query: {},
  } as unknown as NextApiRequest;
}

function makeRes() {
  const res = {
    _status: 0,
    _body: null as any,
    setHeader: vi.fn(function (this: any) {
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
  };
  return res as unknown as NextApiResponse & { _status: number; _body: any };
}

const SCOPES = ['user:read:self', 'models:read:self', 'apps:storage:read'];

const pageBlock = (manifestExtra: Record<string, unknown> = {}) => ({
  appBlock: {
    id: 'apb_page',
    blockId: 'hello-page',
    appId: 'appblk-hello-page',
    status: 'approved',
    currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
    manifest: { scopes: SCOPES, page: { path: '/', title: 'Hello' }, ...manifestExtra },
    approvedScopes: SCOPES,
    app: { allowedScopes: TokenScope.UserRead | TokenScope.ModelsRead },
  },
});

const BODY = {
  blockInstanceId: 'page_apb_page',
  slotContext: { entityType: 'none', slotId: 'app.page' },
};

const VIEWER = { user: { id: 42, isModerator: false, bannedAt: null } };

async function mint() {
  const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
  const res = makeRes();
  await handler(makeReq(BODY), res);
  return res;
}

describe('POST /api/v1/block-tokens — auth: "oauth" manifests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = false;
    mockEnv.APP_DATA_SERVICE_PUBLIC_URL = undefined;
    mockSession.value = VIEWER;
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: SCOPES,
      revokedAt: null,
    });
    mockHub.syncOauthConsentFromGrant.mockResolvedValue({
      clientId: 'appblk-hello-page',
      scope: TokenScope.UserRead | TokenScope.ModelsRead,
      impersonatedBy: null,
    });
    mockHub.mintAppToken.mockResolvedValue({
      accessToken: 'civ_oauth_access',
      expiresAt: '2099-01-01T00:15:00Z',
      expiresIn: 900,
      scope: TokenScope.UserRead | TokenScope.ModelsRead,
      impersonatedBy: null,
    });
  });

  it('a manifest without `auth` mints the JWT with kind block and never calls the hub', async () => {
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(pageBlock());
    const res = await mint();
    expect(res._status).toBe(200);
    expect(res._body).toMatchObject({ token: 'jwt.signed.value', kind: 'block', scopes: SCOPES });
    expect(mockHub.syncOauthConsentFromGrant).not.toHaveBeenCalled();
    expect(mockHub.mintAppToken).not.toHaveBeenCalled();
  });

  it('auth: "oauth" with the flag off still mints the JWT', async () => {
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(pageBlock({ auth: 'oauth' }));
    const res = await mint();
    expect(res._status).toBe(200);
    expect(res._body).toMatchObject({ token: 'jwt.signed.value', kind: 'block' });
    expect(mockHub.mintAppToken).not.toHaveBeenCalled();
  });

  it('flag on + signed-in viewer mints through the hub with the mapped bits', async () => {
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(pageBlock({ auth: 'oauth' }));
    const res = await mint();
    expect(res._status).toBe(200);
    expect(mockHub.syncOauthConsentFromGrant).toHaveBeenCalledWith({
      userId: 42,
      appBlockId: 'apb_page',
      scopes: expect.arrayContaining(['models:read:self']),
      origin: 'mint',
    });
    expect(mockHub.mintAppToken).toHaveBeenCalledWith({
      userId: 42,
      clientId: 'appblk-hello-page',
      scope: TokenScope.UserRead | TokenScope.ModelsRead,
      impersonatedBy: null,
    });
    expect(mockTokenService.sign).not.toHaveBeenCalled();
    expect(res._body).toMatchObject({
      token: 'civ_oauth_access',
      expiresAt: '2099-01-01T00:15:00Z',
      kind: 'oauth',
      scopes: SCOPES,
      needsConsent: false,
      missingScopes: [],
    });
  });

  // An OAuth token's budget is resolved at verify time from the manifest alone, so
  // the response must report that number and not one read from install settings.
  it('reports the budget the OAuth token will carry, not the install setting', async () => {
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
    // A model-slot token mints for moderators only.
    mockSession.value = { user: { ...VIEWER.user, isModerator: true } };
    const scopes = ['user:read:self', 'ai:write:budgeted'];
    const bits = TokenScope.UserRead | TokenScope.AIServicesWrite;
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: scopes,
      revokedAt: null,
    });
    mockHub.syncOauthConsentFromGrant.mockResolvedValue({ clientId: 'appblk-m', scope: bits });
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      source: 'install',
      modelId: 12345,
      slotId: 'model.sidebar_top',
      enabled: true,
      settings: { buzz_budget_per_gen: 53 },
      installedByUserId: 42,
      appBlock: {
        id: 'apb_m',
        blockId: 'm',
        appId: 'appblk-m',
        status: 'approved',
        currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
        manifest: { scopes, auth: 'oauth', page: { buzzBudgetPerGen: 137 } },
        approvedScopes: scopes,
        app: { allowedScopes: bits },
      },
    });
    const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
    const res = makeRes();
    await handler(
      makeReq({
        blockInstanceId: 'bki_x',
        slotContext: { modelId: 12345, slotId: 'model.sidebar_top' },
      }),
      res
    );
    expect(res._status).toBe(200);
    expect(res._body.kind).toBe('oauth');
    expect(mockTokenService.sign).not.toHaveBeenCalled();
    expect(res._body.buzzBudget).toBe(137);
  });

  it('reports no budget for an OAuth token minted without the spend scope', async () => {
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
    const declared = ['user:read:self', 'ai:write:budgeted'];
    // The viewer granted identity only, so the spend scope is withheld from the token.
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['user:read:self'],
      revokedAt: null,
    });
    mockBlockRegistry.resolvePageBlock.mockResolvedValue({
      appBlock: {
        ...pageBlock().appBlock,
        manifest: {
          scopes: declared,
          auth: 'oauth',
          page: { path: '/', title: 'Hello', buzzBudgetPerGen: 137 },
        },
        approvedScopes: declared,
        app: { allowedScopes: TokenScope.UserRead | TokenScope.AIServicesWrite },
      },
    });
    const res = await mint();
    expect(res._status).toBe(200);
    expect(res._body.kind).toBe('oauth');
    expect(res._body.scopes).toEqual(['user:read:self']);
    expect(res._body.missingScopes).toEqual(['ai:write:budgeted']);
    expect(res._body.buzzBudget).toBeUndefined();
  });

  it('flag on + anonymous viewer keeps the stripped anonymous JWT', async () => {
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
    mockSession.value = null;
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(pageBlock({ auth: 'oauth' }));
    const res = await mint();
    expect(res._status).toBe(200);
    expect(mockHub.mintAppToken).not.toHaveBeenCalled();
    expect(res._body).toMatchObject({
      kind: 'block',
      scopes: ['models:read:self', 'apps:storage:read'],
    });
  });

  it('hub consent_required falls back to the JWT with the consent signal, not a 500', async () => {
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
    mockHub.mintAppToken.mockRejectedValue(
      Object.assign(new Error('consent_required'), { code: 'consent_required' })
    );
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(pageBlock({ auth: 'oauth' }));
    const res = await mint();
    expect(res._status).toBe(200);
    expect(mockTokenService.sign).toHaveBeenCalledTimes(1);
    expect(mockTokenService.sign.mock.calls[0][0].scopes).toEqual([
      'models:read:self',
      'apps:storage:read',
    ]);
    expect(res._body).toMatchObject({
      token: 'jwt.signed.value',
      kind: 'block',
      needsConsent: true,
      missingScopes: ['user:read:self'],
    });
  });

  // ⚠ NARROWED (#5127). This pins ONE thing: the endpoint's WIRING for a null mirror
  // — `consent_required` → block JWT + consent signal, never a 500. It says nothing
  // about WHEN the mirror returns null, because the mirror is mocked here, and
  // believing otherwise is exactly how #5127 shipped: this case used to be titled "no
  // active grant to mirror", and the stub returned `null` for a missing grant row
  // while the real function returned a freshly-written consent row carrying
  // `UserRead`. The `describe` below exercises the real mirror for that case.
  it('a null mirror falls back to the JWT with the consent signal rather than a 500', async () => {
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
    mockHub.syncOauthConsentFromGrant.mockResolvedValue(null);
    mockBlockRegistry.resolvePageBlock.mockResolvedValue(pageBlock({ auth: 'oauth' }));
    const res = await mint();
    expect(res._status).toBe(200);
    expect(mockHub.mintAppToken).not.toHaveBeenCalled();
    expect(res._body).toMatchObject({ kind: 'block', needsConsent: true });
  });

  /**
   * #5127 — the REAL `syncOauthConsentFromGrant`, reached through the endpoint.
   *
   * Every case above stubs the consent mirror, and `beforeEach` grants the full
   * manifest, so no case in this file ever put an ungranted viewer in front of real
   * consent code. That combination is why the bypass shipped.
   */
  describe('with the REAL consent mirror', () => {
    beforeEach(async () => {
      const actual = await vi.importActual<
        typeof import('~/server/services/blocks/oauth-consent-sync.service')
      >('~/server/services/blocks/oauth-consent-sync.service');
      mockHub.syncOauthConsentFromGrant.mockImplementation(actual.syncOauthConsentFromGrant);
      mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
      mockBlockRegistry.resolvePageBlock.mockResolvedValue(pageBlock({ auth: 'oauth' }));
      dbMock.dbRead.appBlock.findUnique.mockResolvedValue({ appId: 'appblk-hello-page' });
      mockDbWrite.oauthConsent.findUnique.mockResolvedValue(null);
      mockDbWrite.oauthConsent.upsert.mockResolvedValue({ id: 1 });
    });

    it('a signed-in viewer with no grant row gets no OAuth token and no consent row', async () => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue(null);

      const res = await mint();

      expect(res._status).toBe(200);
      // The invariant is a RELATIONSHIP, not a field: nothing may mint a scope that
      // this same response reports as missing. Before the fix the response said
      // `missingScopes: ['user:read:self']` AND handed back an OAuth token whose
      // bitmask carried `TokenScope.UserRead`.
      expect(res._body.missingScopes).toContain('user:read:self');
      const mintedWithUserRead = mockHub.mintAppToken.mock.calls.filter(
        ([args]) => ((args as { scope: bigint }).scope & TokenScope.UserRead) !== 0n
      );
      expect(mintedWithUserRead).toEqual([]);
      // …and the platform must not have written the consent record it then validates.
      expect(mockDbWrite.oauthConsent.upsert).not.toHaveBeenCalled();
      expect(res._body).toMatchObject({
        token: 'jwt.signed.value',
        kind: 'block',
        needsConsent: true,
      });
    });

    /**
     * 🔴 #5127 SECOND SHAPE, through the endpoint. The grant row EXISTS but omits
     * `user:read:self`, which the same response reports in `missingScopes`. Pre-fix
     * the mirror wrote a row ORing `UserRead` in and the hub minted against it.
     */
    it('a viewer whose grant omits user:read:self gets no OAuth token and no consent row', async () => {
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: ['models:read:self', 'apps:storage:read'],
        revokedAt: null,
        buzzBudgetPerDay: null,
      });

      const res = await mint();

      expect(res._status).toBe(200);
      expect(res._body.missingScopes).toContain('user:read:self');
      const mintedWithUserRead = mockHub.mintAppToken.mock.calls.filter(
        ([args]) => ((args as { scope: bigint }).scope & TokenScope.UserRead) !== 0n
      );
      expect(mintedWithUserRead).toEqual([]);
      expect(mockDbWrite.oauthConsent.upsert).not.toHaveBeenCalled();
      expect(res._body).toMatchObject({ kind: 'block', needsConsent: true });
    });

    /**
     * 🔴 #5127 (F1) — the non-terminating consent loop, closed at the branch
     * condition rather than inside the mirror.
     *
     * An APPROVED manifest declaring `auth: "oauth"` but NOT `user:read:self`, for a
     * viewer who granted everything it declares. The mirror cannot claim `UserRead`,
     * the hub would refuse, and `withheld` would come back as
     * `consentGatedScopes(signable)` — `collections:read:private`, a scope THIS VIEWER
     * ALREADY GRANTED. It would be stripped from the token and reported missing, the
     * host would render its persistent "missing permissions" banner, and re-consent
     * would re-offer the same already-granted set for ever.
     *
     * The assertion is that relationship, not a field: no scope the viewer granted may
     * be reported missing. `manifestCanMintOauthToken` keeps the branch unentered, so
     * the block gets a clean JWT carrying everything it declared.
     */
    it('an approved auth: "oauth" manifest with no user:read:self mints a clean JWT, not a consent loop', async () => {
      const DECLARED = ['models:read:self', 'collections:read:private'];
      const base = pageBlock({ auth: 'oauth', scopes: DECLARED });
      mockBlockRegistry.resolvePageBlock.mockResolvedValue({
        appBlock: { ...base.appBlock, approvedScopes: DECLARED },
      });
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: DECLARED,
        revokedAt: null,
        buzzBudgetPerDay: null,
      });

      const res = await mint();

      expect(res._status).toBe(200);
      expect(res._body.missingScopes).toEqual([]);
      for (const granted of DECLARED) expect(res._body.scopes).toContain(granted);
      expect(res._body).toMatchObject({ kind: 'block', needsConsent: false });
      // The branch was never entered — not merely refused inside it.
      expect(mockHub.syncOauthConsentFromGrant).not.toHaveBeenCalled();
      expect(mockHub.mintAppToken).not.toHaveBeenCalled();
      expect(mockDbWrite.oauthConsent.upsert).not.toHaveBeenCalled();
    });

    it('a viewer who granted user:read:self still mints through the hub', async () => {
      // grantedScopes: SCOPES from the outer beforeEach — includes user:read:self.
      mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
        grantedScopes: SCOPES,
        revokedAt: null,
        buzzBudgetPerDay: null,
      });

      const res = await mint();

      expect(res._status).toBe(200);
      expect(res._body).toMatchObject({
        token: 'civ_oauth_access',
        kind: 'oauth',
        needsConsent: false,
        missingScopes: [],
      });
      expect(mockHub.mintAppToken).toHaveBeenCalledWith({
        userId: 42,
        clientId: 'appblk-hello-page',
        scope: TokenScope.UserRead | TokenScope.ModelsRead,
        impersonatedBy: null,
      });
      expect(mockDbWrite.oauthConsent.upsert.mock.calls[0][0].update.scope).toBe(
        TokenScope.UserRead | TokenScope.ModelsRead
      );
    });
  });
});

/**
 * The App Storage writes cutover (`app-data-writes-routing.ts`). The mint's answer carries
 * `appData: { url, slug }` only for a production page run of an app the
 * `app-data-writes-via-service` flag is on for, with a block token and the service URL set. Each
 * case below flips ONE of those and asserts the key is ABSENT from the answer.
 *
 * Fixture values are pairwise distinct (app block id, blockId, appId, service URL), and the flag
 * answers `true` only for the exact flag key, entity and context, so a call with any of them
 * transposed reads as off.
 */
const SERVICE_URL = 'https://records.example.test/edge';
const APP_DATA_FLAG = 'app-data-writes-via-service';

const cutoverBlock = (manifestExtra: Record<string, unknown> = {}) => ({
  id: 'apb_wren_3318',
  blockId: 'lantern-notes',
  appId: 'appblk-heron-7702',
  status: 'approved',
  currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
  manifest: { scopes: SCOPES, page: { path: '/', title: 'Notes' }, ...manifestExtra },
  approvedScopes: SCOPES,
  app: { allowedScopes: TokenScope.UserRead | TokenScope.ModelsRead },
});

const PAGE_BODY = {
  blockInstanceId: 'page_apb_wren_3318',
  slotContext: { entityType: 'none', slotId: 'app.page' },
};
const MODEL_BODY = {
  blockInstanceId: 'bki_x',
  slotContext: { modelId: 12345, slotId: 'model.sidebar_top' },
};

async function mintBody(body: unknown) {
  const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
  const res = makeRes();
  await handler(makeReq(body), res);
  return res;
}

describe('POST /api/v1/block-tokens — BLOCK_INIT.appData (writes via the app-data service)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = false;
    mockEnv.APP_DATA_SERVICE_PUBLIC_URL = SERVICE_URL;
    mockFlipt.on = true;
    mockFlipt.override.mockImplementation(() => undefined);
    mockFlipt.read.mockImplementation(
      async (flag: string, entityId: string, context: Record<string, string>) =>
        mockFlipt.on &&
        flag === APP_DATA_FLAG &&
        entityId === 'apb_wren_3318' &&
        context?.blockId === 'lantern-notes'
    );
    // A model-slot token mints for moderators only.
    mockSession.value = { user: { id: 42, isModerator: true, bannedAt: null } };
    mockDbWrite.user.findUnique.mockResolvedValue({ deletedAt: null, bannedAt: null });
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: SCOPES,
      revokedAt: null,
    });
    mockBlockRegistry.resolvePageBlock.mockResolvedValue({ appBlock: cutoverBlock() });
    mockBlockRegistry.resolveBlockInstance.mockResolvedValue({
      source: 'install',
      modelId: 12345,
      slotId: 'model.sidebar_top',
      enabled: true,
      settings: {},
      installedByUserId: 42,
      appBlock: cutoverBlock(),
    });
    mockHub.syncOauthConsentFromGrant.mockResolvedValue({
      clientId: 'appblk-heron-7702',
      scope: TokenScope.UserRead | TokenScope.ModelsRead,
      impersonatedBy: null,
    });
    mockHub.mintAppToken.mockResolvedValue({
      accessToken: 'civ_oauth_access',
      expiresAt: '2099-01-01T00:15:00Z',
      expiresIn: 900,
      scope: TokenScope.UserRead | TokenScope.ModelsRead,
      impersonatedBy: null,
    });
  });

  it('a production page run of a flagged app, with a block token and the URL set, carries { url, slug }', async () => {
    const res = await mintBody(PAGE_BODY);
    expect(res._status).toBe(200);
    expect(res._body.kind).toBe('block');
    expect(res._body.appData).toEqual({ url: SERVICE_URL, slug: 'lantern-notes' });
    expect(mockFlipt.read).toHaveBeenCalledWith(APP_DATA_FLAG, 'apb_wren_3318', {
      blockId: 'lantern-notes',
    });
  });

  it('flag off for the app: the key is absent', async () => {
    mockFlipt.on = false;
    const res = await mintBody(PAGE_BODY);
    expect(res._status).toBe(200);
    expect(res._body).not.toHaveProperty('appData');
  });

  it('URL unset: the key is absent, and the flag is never read', async () => {
    mockEnv.APP_DATA_SERVICE_PUBLIC_URL = undefined;
    const res = await mintBody(PAGE_BODY);
    expect(res._status).toBe(200);
    expect(res._body).not.toHaveProperty('appData');
    expect(mockFlipt.read).not.toHaveBeenCalled();
  });

  it('URL not plain https (the env parse fell through): the key is absent', async () => {
    mockEnv.APP_DATA_SERVICE_PUBLIC_URL = 'http://records.example.test/edge';
    const res = await mintBody(PAGE_BODY);
    expect(res._status).toBe(200);
    expect(res._body).not.toHaveProperty('appData');
  });

  it('a dev-tunnel preview of the same app: the key is absent', async () => {
    const res = await mintBody({ ...PAGE_BODY, devTunnel: true });
    expect(res._status).toBe(200);
    expect(res._body).not.toHaveProperty('appData');
  });

  it('the model-slot path of the same app: the key is absent', async () => {
    const res = await mintBody(MODEL_BODY);
    expect(res._status).toBe(200);
    expect(res._body.kind).toBe('block');
    expect(res._body).not.toHaveProperty('appData');
  });

  it('an OAuth token for the same app: the key is absent', async () => {
    mockEnv.APP_BLOCK_OAUTH_TOKENS_ENABLED = true;
    mockBlockRegistry.resolvePageBlock.mockResolvedValue({
      appBlock: cutoverBlock({ auth: 'oauth' }),
    });
    const res = await mintBody(PAGE_BODY);
    expect(res._status).toBe(200);
    expect(res._body.kind).toBe('oauth');
    expect(res._body).not.toHaveProperty('appData');
  });

  it('a flag read that throws reads as off: the key is absent and the mint still answers', async () => {
    mockFlipt.read.mockImplementation(async () => {
      throw new Error('Flag not found');
    });
    const res = await mintBody(PAGE_BODY);
    expect(res._status).toBe(200);
    expect(res._body).not.toHaveProperty('appData');
  });
});
