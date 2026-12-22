import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * APP DEV TUNNEL — router authz matrix for startDevTunnel / stopDevTunnel /
 * devTunnelStatus / devTunnelDnsReady (appDeveloperProcedure + enforceAppBlocksFlag + the
 * `app-blocks-dev-tunnel` kill-switch + ownership):
 *
 *   - non-author (plain non-mod, no cohort) → FORBIDDEN (author capability off).
 *   - author + dev-tunnel flag OFF → FORBIDDEN.
 *   - author + flag ON + NON-owner of blockId → NOT_FOUND (no oracle).
 *   - author + flag ON + owner → mints (service called with the caller's userId).
 */

const {
  mockIsAppBlocksEnabled,
  mockIsDevTunnelEnabled,
  mockResolveDev,
  mockStart,
  mockStop,
  mockStopForUserBlock,
  mockGetActive,
  mockDnsReadiness,
} = vi.hoisted(() => ({
  mockDnsReadiness: vi.fn(),
  mockIsAppBlocksEnabled: vi.fn(async () => true),
  mockIsDevTunnelEnabled: vi.fn(async () => true),
  mockResolveDev: vi.fn(),
  mockStart: vi.fn(),
  mockStop: vi.fn(async () => true),
  mockStopForUserBlock: vi.fn(async () => true),
  mockGetActive: vi.fn(async () => null),
  // Ephemeral dev-tunnel rate limiter (INCR + first-hit EX). Default counter = 1
  // (under the limit). Only the ephemeral branch touches it.
}));

vi.mock('~/server/services/block-registry.service', () => ({
  BlockRegistry: {
    listForModel: vi.fn(),
    installOnModel: vi.fn(),
    updateSettings: vi.fn(),
    toggleEnabled: vi.fn(),
    uninstallFromModel: vi.fn(),
    resolveDevPageBlockForAuthor: mockResolveDev,
  },
}));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksDevTunnelEnabled: mockIsDevTunnelEnabled,
}));
vi.mock('~/server/services/blocks/dev-tunnel.service', () => ({
  startDevTunnel: mockStart,
  stopDevTunnel: mockStop,
  stopDevTunnelForUserBlock: mockStopForUserBlock,
  getActiveDevTunnel: mockGetActive,
}));
vi.mock('~/server/services/blocks/dev-tunnel-dns.service', () => ({
  getDevTunnelDnsReadiness: mockDnsReadiness,
}));
vi.mock('~/server/middleware/block-scope.middleware', () => ({
  verifyBlockToken: vi.fn(),
  parseSubjectUserId: vi.fn(),
}));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({ getOrchestratorToken: vi.fn() }));
vi.mock('~/server/services/orchestrator/orchestration-new.service', () => ({
  buildGenerationContext: vi.fn(),
  createWorkflowStepsFromGraphInput: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({
  submitWorkflow: vi.fn(),
  getWorkflow: vi.fn(),
  cancelWorkflow: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/promptAuditing', () => ({ auditPromptServer: vi.fn() }));
vi.mock('~/server/services/user.service', () => ({ getUserById: vi.fn() }));
vi.mock('~/server/services/buzz.service', () => ({
  getUserBuzzAccounts: vi.fn(async () => ({ yellow: 0, blue: 0, green: 0 })),
}));
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return { rateLimit: () => middleware(({ next }) => next()) };
});

import { blocksRouter } from '../blocks.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';
const mockSysRedis = redisMock.sysRedis;
redisMock.redis.set.mockImplementation(async () => undefined);
redisMock.sysRedis.incrBy.mockImplementation(async () => 1);
redisMock.sysRedis.expire.mockImplementation(async () => 1);
redisMock.sysRedis.ttl.mockImplementation(async () => 3600);

function authedCtx(userId: number, isModerator = true) {
  return {
    acceptableOrigin: true,
    user: { id: userId, isModerator, onboarding: 0x1f } as never,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: {} as never,
    track: undefined,
  };
}

const OWN_APP = {
  appBlockId: 'apb_dev',
  blockId: 'my-app',
  appId: 'appblk-my-app',
  status: 'pending',
  trustTier: 'unverified',
  name: 'My App',
  pageTitle: 'My App',
  sandbox: '',
  scopes: [],
  contentRating: null,
};

// Ephemeral (pre-submit) resolution — the synthetic shape resolveEphemeralDevPageBlock
// returns when the caller owns NO AppBlock row for an UNCLAIMED slug.
const EPHEMERAL_APP = {
  appBlockId: 'ephemeral-new-app',
  blockId: 'new-app',
  appId: 'ephemeral-new-app',
  status: 'ephemeral',
  trustTier: 'unverified',
  name: 'new-app',
  pageTitle: 'new-app',
  sandbox: 'allow-scripts allow-forms',
  scopes: [],
  contentRating: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockIsAppBlocksEnabled.mockResolvedValue(true);
  mockIsDevTunnelEnabled.mockResolvedValue(true);
  mockResolveDev.mockResolvedValue(OWN_APP);
  mockSysRedis.incrBy.mockResolvedValue(1); // under the ephemeral rate limit
  mockSysRedis.expire.mockResolvedValue(1);
  mockSysRedis.ttl.mockResolvedValue(3600);
  mockStart.mockResolvedValue({
    sessionId: 'bki_s',
    host: 'dev-0123456789abcdef.civit.ai',
    url: 'https://civitai.com/apps/dev/my-app',
    expiresAt: 9e9,
    spendCapBuzz: 5000,
  });
});

const PUBKEY = 'ssh-ed25519 AAAAExampleKey dev@laptop';
const input = { blockId: 'my-app', sshPublicKey: PUBKEY };
type Caller = ReturnType<typeof blocksRouter.createCaller>;

describe('startDevTunnel — authz matrix', () => {
  it('non-author (plain non-mod, capability off) → FORBIDDEN, never mints', async () => {
    const caller = blocksRouter.createCaller(authedCtx(42, false) as never);
    await expect(caller.startDevTunnel(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('author + dev-tunnel flag OFF → FORBIDDEN, never mints', async () => {
    mockIsDevTunnelEnabled.mockResolvedValue(false);
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    await expect(caller.startDevTunnel(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('author + flag ON + NON-owner of blockId → NOT_FOUND (no oracle), never mints', async () => {
    mockResolveDev.mockResolvedValue(null); // foreign/absent app
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    await expect(caller.startDevTunnel(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('an impersonation → FORBIDDEN, never mints', async () => {
    const caller = blocksRouter.createCaller({
      ...authedCtx(100, true),
      impersonatedBy: 7,
    } as never);
    await expect(caller.startDevTunnel(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Apps are paused while impersonating',
    });
    expect(mockStart).not.toHaveBeenCalled();
    // Control: the same caller without the impersonation mints.
    await blocksRouter.createCaller(authedCtx(100, true) as never).startDevTunnel(input);
    expect(mockStart).toHaveBeenCalledTimes(1);
  });

  it('author + flag ON + OWNER → mints, bound to the CALLER’s userId', async () => {
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    const res = await caller.startDevTunnel(input);
    expect(res.host).toMatch(/^dev-[a-f0-9]{16}\.civit\.ai$/);
    expect(mockStart).toHaveBeenCalledWith({
      userId: 100,
      blockId: 'my-app',
      sshPublicKey: PUBKEY,
    });
    // ownership resolve was scoped to the caller
    expect(mockResolveDev).toHaveBeenCalledWith('my-app', 100, { db: 'write' });
  });

  it('passes the CLI-declared manifest auth through to the session', async () => {
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    await caller.startDevTunnel({ ...input, declaredAuth: 'oauth' });
    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ declaredAuth: 'oauth' }));
    await expect(
      caller.startDevTunnel({ ...input, declaredAuth: 'basic' as never })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('startDevTunnel — EPHEMERAL pre-submit rate limit (Phase 1)', () => {
  const ephemeralInput = { blockId: 'new-app', sshPublicKey: PUBKEY };

  it('ephemeral start UNDER the limit → mints, and increments the per-user limiter', async () => {
    mockResolveDev.mockResolvedValue(EPHEMERAL_APP);
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    const res = await caller.startDevTunnel(ephemeralInput);
    expect(res.host).toMatch(/^dev-[a-f0-9]{16}\.civit\.ai$/);
    // The ephemeral limiter was incremented on the caller's own key.
    expect(mockSysRedis.incrBy).toHaveBeenCalledTimes(1);
    expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
      expect.stringContaining('dev-tunnel-ephemeral-rate-limit:100'),
      1
    );
    expect(mockStart).toHaveBeenCalledWith({
      userId: 100,
      blockId: 'new-app',
      sshPublicKey: PUBKEY,
    });
  });

  it('ephemeral start OVER the limit → TOO_MANY_REQUESTS, never mints', async () => {
    mockResolveDev.mockResolvedValue(EPHEMERAL_APP);
    mockSysRedis.incrBy.mockResolvedValue(21); // max is 20
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    const refused = await caller.startDevTunnel(ephemeralInput).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    // The window's remaining TTL (3600 in this harness) and the abuse id, no counts.
    expect(rateLimitMetaOf(refused)).toEqual({
      retryAfterSeconds: 3600,
      retryAt: expect.any(String),
      id: 'apps.dev-tunnel-starts',
      kind: 'abuse',
    });
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('ephemeral start with a Redis-DOWN limiter → fails CLOSED (TOO_MANY_REQUESTS), never mints', async () => {
    mockResolveDev.mockResolvedValue(EPHEMERAL_APP);
    mockSysRedis.incrBy.mockRejectedValue(new Error('redis down'));
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    const refused = await caller.startDevTunnel(ephemeralInput).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    // The store is down, not the window spent: a short retry.
    expect(rateLimitMetaOf(refused)).toMatchObject({
      retryAfterSeconds: 60,
      id: 'apps.dev-tunnel-starts',
    });
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('the OWNED (non-ephemeral) path NEVER touches the ephemeral limiter', async () => {
    // OWN_APP has status:'pending' (an owned, real row) — not 'ephemeral'.
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    await caller.startDevTunnel(input);
    expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    expect(mockStart).toHaveBeenCalledTimes(1);
  });

  it('a FOREIGN/absent slug (resolve → null) → NOT_FOUND WITHOUT touching the ephemeral limiter', async () => {
    // The resolver already refused (foreign-claimed OR non-canonical slug → the
    // same bare null). The router must NOT_FOUND at the ownership gate BEFORE the
    // ephemeral branch — so a probe for someone else's slug can never even
    // consume the caller's rate-limit budget (the claimed-vs-unclaimed budget
    // asymmetry the honest-oracle comment documents). Distinct from the "OWNED
    // path" test above: that resolves to a real row, this resolves to null.
    mockResolveDev.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    await expect(
      caller.startDevTunnel({ blockId: 'their-app', sshPublicKey: PUBKEY })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
  });
});

describe('stopDevTunnel / devTunnelStatus', () => {
  it('stopDevTunnel by sessionId → ownership-checked service call', async () => {
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    const res = await caller.stopDevTunnel({ sessionId: 'bki_s' });
    expect(res).toEqual({ ok: true, stopped: true });
    expect(mockStop).toHaveBeenCalledWith(100, 'bki_s');
  });

  it('stopDevTunnel under an impersonation → FORBIDDEN, never stops', async () => {
    const caller = blocksRouter.createCaller({
      ...authedCtx(100, true),
      impersonatedBy: 7,
    } as never);
    await expect(caller.stopDevTunnel({ sessionId: 'bki_s' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Apps are paused while impersonating',
    });
    await expect(caller.stopDevTunnel({ blockId: 'my-app' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Apps are paused while impersonating',
    });
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockStopForUserBlock).not.toHaveBeenCalled();
    // Control: the same caller without the impersonation stops.
    await blocksRouter.createCaller(authedCtx(100, true) as never).stopDevTunnel({
      sessionId: 'bki_s',
    });
    expect(mockStop).toHaveBeenCalledTimes(1);
  });

  it('stopDevTunnel flag OFF → FORBIDDEN', async () => {
    mockIsDevTunnelEnabled.mockResolvedValue(false);
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    await expect(caller.stopDevTunnel({ blockId: 'my-app' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('devTunnelStatus returns active:false when no tunnel', async () => {
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    expect(await caller.devTunnelStatus({ blockId: 'my-app' })).toEqual({ active: false });
  });

  it('devTunnelStatus returns the live session for the owner', async () => {
    mockGetActive.mockResolvedValue({
      sessionId: 'bki_s',
      userId: 100,
      blockId: 'my-app',
      host: 'dev-0123456789abcdef.civit.ai',
      hardExpiresAt: 9e9,
      spendCapBuzz: 5000,
    });
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    const res = await caller.devTunnelStatus({ blockId: 'my-app' });
    expect(res).toMatchObject({ active: true, host: 'dev-0123456789abcdef.civit.ai' });
  });
});

describe('devTunnelDnsReady', () => {
  it("answers for the caller's own tunnel, keyed by their user id and the blockId", async () => {
    mockDnsReadiness.mockResolvedValue({ active: true, ready: false });
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    expect(await caller.devTunnelDnsReady({ blockId: 'my-app' })).toEqual({
      active: true,
      ready: false,
    });
    expect(mockDnsReadiness).toHaveBeenCalledExactlyOnceWith(100, 'my-app');
  });

  it('accepts no hostname: an extra `host` input never reaches the check', async () => {
    mockDnsReadiness.mockResolvedValue({ active: false });
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    await caller.devTunnelDnsReady({ blockId: 'my-app', host: 'example.org' } as never);
    expect(mockDnsReadiness).toHaveBeenCalledExactlyOnceWith(100, 'my-app');
  });

  it('flag OFF → FORBIDDEN before any check', async () => {
    mockIsDevTunnelEnabled.mockResolvedValue(false);
    const caller = blocksRouter.createCaller(authedCtx(100, true) as never);
    await expect(caller.devTunnelDnsReady({ blockId: 'my-app' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockDnsReadiness).not.toHaveBeenCalled();
  });

  it('non-author → FORBIDDEN before any check', async () => {
    const caller = blocksRouter.createCaller(authedCtx(100, false) as never);
    await expect(caller.devTunnelDnsReady({ blockId: 'my-app' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockDnsReadiness).not.toHaveBeenCalled();
  });
});

/**
 * OAuth token-scope gate on the dev-tunnel procs. enforceTokenScope (trpc.ts)
 * runs in the publicProcedure base chain, BEFORE the appDeveloperProcedure author
 * gate, so a token lacking AppBlocksDevTunnel is rejected at the scope gate with a
 * message mentioning "scope" (distinguishing it from the author-capability
 * FORBIDDEN). Bitmask values are hard-coded so a drift in the enum trips the test.
 *
 *   - Full personal API key (33554431)           → passes gate (no regression;
 *                                                    enforceTokenScope skips the check for it).
 *   - Full OAuth token (33554431, no opt-in bits)  → FORBIDDEN at the scope gate.
 *   - New CLI OAuth token (UserRead|AppBlocksSubmit|AppBlocksDevTunnel = 100663297)
 *                                                 → passes gate.
 *   - Old CLI OAuth token (UserRead|AppBlocksSubmit = 33554433, NO DevTunnel bit)
 *                                                 → FORBIDDEN at the scope gate.
 */
describe('dev-tunnel procs — AppBlocksDevTunnel scope gate', () => {
  const FULL = 33554431n; // TokenScope.Full
  const NEW_CLI = 1n | (1n << 25n) | (1n << 26n); // UserRead|AppBlocksSubmit|AppBlocksDevTunnel = 100663297
  const OLD_CLI = 1n | (1n << 25n); // UserRead|AppBlocksSubmit = 33554433 (pre-widen CLI token)

  // Ctx for a token-authenticated caller (apiKeyId set) carrying `scope`. isModerator
  // stays true so the author gate is satisfied and the ONLY thing under test is the scope gate.
  function tokenCtx(userId: number, scope: bigint) {
    return { ...authedCtx(userId, true), apiKeyId: 999, tokenScope: scope };
  }
  // The `civitai login` token: an `Access` key issued to the first-party `civitai-cli` client.
  function cliCtx(userId: number, scope: bigint) {
    return {
      ...tokenCtx(userId, scope),
      apiKeyType: 'Access',
      subject: { type: 'oauth', id: 'civitai-cli' },
    };
  }
  // A Full personal API key, as bearer-token resolves it: refused, it is no App Blocks author
  // credential.
  const PERSONAL_KEY_REFUSED = {
    code: 'FORBIDDEN',
    message: expect.stringContaining('Personal API keys'),
  };
  function fullKeyCtx(userId: number) {
    return { ...tokenCtx(userId, FULL), apiKeyType: 'User', subject: { type: 'apiKey', id: 999 } };
  }
  // A third-party app's Full OAuth token: Full holds neither opt-in bit.
  function fullOauthCtx(userId: number) {
    return {
      ...tokenCtx(userId, FULL),
      apiKeyType: 'Access',
      subject: { type: 'oauth', id: 'third-party-app' },
    };
  }

  it('sanity: the hard-coded bitmasks match the enum', () => {
    expect(TokenScope.Full).toBe(FULL);
    expect(TokenScope.UserRead | TokenScope.AppBlocksSubmit | TokenScope.AppBlocksDevTunnel).toBe(
      NEW_CLI
    );
    expect(TokenScope.UserRead | TokenScope.AppBlocksSubmit).toBe(OLD_CLI);
  });

  describe('startDevTunnel', () => {
    it('Full personal key is refused, never mints', async () => {
      const caller = blocksRouter.createCaller(fullKeyCtx(100) as never);
      await expect(caller.startDevTunnel(input)).rejects.toMatchObject(PERSONAL_KEY_REFUSED);
      expect(mockStart).not.toHaveBeenCalled();
    });

    it('new CLI OAuth token (with DevTunnel bit) passes the scope gate and mints', async () => {
      const caller = blocksRouter.createCaller(cliCtx(100, NEW_CLI) as never);
      const res = await caller.startDevTunnel(input);
      expect(res.host).toMatch(/^dev-[a-f0-9]{16}\.civit\.ai$/);
      expect(mockStart).toHaveBeenCalledWith({
        userId: 100,
        blockId: 'my-app',
        sshPublicKey: PUBKEY,
      });
    });

    it('old CLI OAuth token (no DevTunnel bit) → FORBIDDEN at the scope gate, never mints', async () => {
      const caller = blocksRouter.createCaller(cliCtx(100, OLD_CLI) as never);
      await expect(caller.startDevTunnel(input)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('scope'),
      });
      expect(mockStart).not.toHaveBeenCalled();
    });
  });

  describe('stopDevTunnel', () => {
    it('Full personal key is refused', async () => {
      mockStop.mockClear();
      const caller = blocksRouter.createCaller(fullKeyCtx(100) as never);
      await expect(caller.stopDevTunnel({ sessionId: 'bki_s' })).rejects.toMatchObject(
        PERSONAL_KEY_REFUSED
      );
      expect(mockStop).not.toHaveBeenCalled();
    });

    it('new CLI OAuth token (with DevTunnel bit) passes the scope gate', async () => {
      const caller = blocksRouter.createCaller(cliCtx(100, NEW_CLI) as never);
      expect(await caller.stopDevTunnel({ sessionId: 'bki_s' })).toEqual({
        ok: true,
        stopped: true,
      });
      expect(mockStop).toHaveBeenCalledWith(100, 'bki_s');
    });

    it('old CLI OAuth token (no DevTunnel bit) → FORBIDDEN at the scope gate', async () => {
      const caller = blocksRouter.createCaller(cliCtx(100, OLD_CLI) as never);
      await expect(caller.stopDevTunnel({ sessionId: 'bki_s' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('scope'),
      });
      expect(mockStop).not.toHaveBeenCalled();
    });
  });

  describe('devTunnelStatus', () => {
    it('Full personal key is refused', async () => {
      mockGetActive.mockClear();
      const caller = blocksRouter.createCaller(fullKeyCtx(100) as never);
      await expect(caller.devTunnelStatus({ blockId: 'my-app' })).rejects.toMatchObject(
        PERSONAL_KEY_REFUSED
      );
      expect(mockGetActive).not.toHaveBeenCalled();
    });

    it('new CLI OAuth token (with DevTunnel bit) passes the scope gate', async () => {
      mockGetActive.mockResolvedValue(null);
      const caller = blocksRouter.createCaller(cliCtx(100, NEW_CLI) as never);
      expect(await caller.devTunnelStatus({ blockId: 'my-app' })).toEqual({ active: false });
      expect(mockGetActive).toHaveBeenCalledWith(100, 'my-app');
    });

    it('old CLI OAuth token (no DevTunnel bit) → FORBIDDEN at the scope gate', async () => {
      const caller = blocksRouter.createCaller(cliCtx(100, OLD_CLI) as never);
      await expect(caller.devTunnelStatus({ blockId: 'my-app' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('scope'),
      });
      expect(mockGetActive).not.toHaveBeenCalled();
    });
  });

  describe('devTunnelDnsReady', () => {
    it('Full personal key is refused', async () => {
      mockDnsReadiness.mockClear();
      const caller = blocksRouter.createCaller(fullKeyCtx(100) as never);
      await expect(caller.devTunnelDnsReady({ blockId: 'my-app' })).rejects.toMatchObject(
        PERSONAL_KEY_REFUSED
      );
      expect(mockDnsReadiness).not.toHaveBeenCalled();
    });

    it.each([['new CLI OAuth token (with DevTunnel bit)', cliCtx(100, NEW_CLI)]])(
      '%s passes the scope gate',
      async (_label, ctx) => {
        mockDnsReadiness.mockResolvedValue({ active: false });
        const caller = blocksRouter.createCaller(ctx as never);
        expect(await caller.devTunnelDnsReady({ blockId: 'my-app' })).toEqual({ active: false });
        expect(mockDnsReadiness).toHaveBeenCalledExactlyOnceWith(100, 'my-app');
      }
    );

    it('old CLI OAuth token (no DevTunnel bit) → FORBIDDEN at the scope gate', async () => {
      const caller = blocksRouter.createCaller(cliCtx(100, OLD_CLI) as never);
      await expect(caller.devTunnelDnsReady({ blockId: 'my-app' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('scope'),
      });
      expect(mockDnsReadiness).not.toHaveBeenCalled();
    });
  });

  describe('a Full OAuth token without the DevTunnel bit', () => {
    it.each([
      ['startDevTunnel', (c: Caller) => c.startDevTunnel(input), mockStart],
      ['stopDevTunnel', (c: Caller) => c.stopDevTunnel({ sessionId: 'bki_s' }), mockStop],
      ['devTunnelStatus', (c: Caller) => c.devTunnelStatus({ blockId: 'my-app' }), mockGetActive],
      [
        'devTunnelDnsReady',
        (c: Caller) => c.devTunnelDnsReady({ blockId: 'my-app' }),
        mockDnsReadiness,
      ],
    ] as const)('%s → FORBIDDEN at the scope gate', async (_name, call, mock) => {
      mock.mockClear();
      const caller = blocksRouter.createCaller(fullOauthCtx(100) as never);
      await expect(call(caller)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('scope'),
      });
      expect(mock).not.toHaveBeenCalled();
    });
  });
});

describe('app repository credentials refuse an impersonated session', () => {
  const REPO_REFUSED = "App repository access can't be granted while impersonating";
  it.each([
    ['getMyAppRepo', (c: Caller) => c.getMyAppRepo({ appBlockId: 'apb_dev' })],
    ['getMyForgejoCloneInfo', (c: Caller) => c.getMyForgejoCloneInfo({ appBlockId: 'apb_dev' })],
  ] as const)('%s: refused, while the user’s own session goes on', async (_name, call) => {
    await expect(
      call(blocksRouter.createCaller({ ...authedCtx(100, true), impersonatedBy: 7 } as never))
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: REPO_REFUSED });
    // Control: without the impersonation the call reaches the next gate (Apps off in this ctx).
    const error = await call(blocksRouter.createCaller(authedCtx(100, true) as never)).catch(
      (e: unknown) => e
    );
    expect((error as { message?: string } | undefined)?.message).not.toBe(REPO_REFUSED);
  });
});
