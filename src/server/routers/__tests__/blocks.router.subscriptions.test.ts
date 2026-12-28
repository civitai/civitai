import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';

/**
 * Coverage for the four user-subscription procedures on blocksRouter:
 *   - listMySubscriptions (guarded: auth required)
 *   - listAvailable (public)
 *   - upsertSubscription (guarded: per-block-id settings validation,
 *     status='approved' gate)
 *   - deleteSubscription (guarded: owner-only via service layer)
 *
 * The service layer (BlockRegistry) is mocked at the module boundary so
 * we exercise only the router's auth gates, input shape, and forwarded
 * arguments.
 */

const {
  mockListUserSubscriptions,
  mockListAvailable,
  mockUpsertSubscription,
  mockDeleteSubscription,
  mockInstallOnModel,
  mockUpdateSettings,
  mockToggleEnabled,
  mockUninstallFromModel,
  mockIsAppBlocksEnabled,
  mockGetUserBuzzAccounts,
} = vi.hoisted(() => ({
  mockListUserSubscriptions: vi.fn(),
  mockListAvailable: vi.fn(),
  mockUpsertSubscription: vi.fn(),
  mockDeleteSubscription: vi.fn(async () => undefined),
  mockInstallOnModel: vi.fn(),
  mockUpdateSettings: vi.fn(async () => undefined),
  mockToggleEnabled: vi.fn(async () => undefined),
  mockUninstallFromModel: vi.fn(async () => undefined),
  mockIsAppBlocksEnabled: vi.fn(async () => true),
  mockGetUserBuzzAccounts: vi.fn(async () => ({ yellow: 0, blue: 0, green: 0 })),
}));

vi.mock('~/server/services/block-registry.service', () => ({
  BlockRegistry: {
    listForModel: vi.fn(),
    installOnModel: mockInstallOnModel,
    updateSettings: mockUpdateSettings,
    toggleEnabled: mockToggleEnabled,
    uninstallFromModel: mockUninstallFromModel,
    listUserSubscriptions: mockListUserSubscriptions,
    listAvailable: mockListAvailable,
    upsertSubscription: mockUpsertSubscription,
    deleteSubscription: mockDeleteSubscription,
    upsertUserSettings: vi.fn(),
    getEffectiveCheckpoint: vi.fn(),
  },
}));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
}));
vi.mock('~/server/middleware/block-scope.middleware', () => ({
  verifyBlockToken: vi.fn(),
  parseSubjectUserId: vi.fn(),
}));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/orchestration-new.service', () => ({
  buildGenerationContext: vi.fn(),
  createWorkflowStepsFromGraphInput: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({
  submitWorkflow: vi.fn(),
  getWorkflow: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/promptAuditing', () => ({
  auditPromptServer: vi.fn(),
}));
vi.mock('~/server/services/user.service', () => ({ getUserById: vi.fn() }));
// blocks.router imports getUserBuzzAccounts from buzz.service, which transitively
// pulls in ~/server/redis/caches → orchestrator/models → resource-data.redis.
// That last module reads `REDIS_KEYS.GENERATION.RESOURCE_DATA` at import time,
// which throws under the trimmed redis-client mock above (no GENERATION key).
// Mocking buzz.service at the boundary cuts that import chain — same approach the
// sibling blocks.router.workflow.test.ts uses — so the suite can load.
vi.mock('~/server/services/buzz.service', () => ({
  getUserBuzzAccounts: mockGetUserBuzzAccounts,
}));
// blocks.router imports `rateLimit` from middleware.trpc, which transitively
// pulls in user-preferences.service → caches.ts → tag.selector (a top-level
// `Prisma.validator(...)` call). In a fresh worktree the generated Prisma client
// can't be produced (NixOS engine fetch), so evaluating that chain throws at
// import time. Mock middleware.trpc with a pass-through `rateLimit` middleware
// (built from the real, lightweight `middleware` factory) to cut the chain —
// rate-limiting isn't under test here. (Same shim the sibling
// blocks.router.getInstallConfig.test.ts / flag-gate.test.ts use.)
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return {
    rateLimit: () => middleware(({ next }) => next()),
  };
});

import { blocksRouter } from '../blocks.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
redisMock.redis.set.mockImplementation(async () => undefined);
const mockDbReadAppBlockFindUnique = dbMock.dbRead.appBlock.findUnique;
const mockDbWriteModelFindUnique = dbMock.dbWrite.model.findUnique;
const mockDbWriteSubscriptionFindUnique = dbMock.dbWrite.blockUserSubscription.findUnique;

function authedCtx(userId: number, isModerator = true) {
  return {
    acceptableOrigin: true,
    // Phase 2: the management procedures are now `moderatorProcedure`, so the
    // happy path needs a moderator user. onboarding=0x1F is retained from the
    // pre-Phase-2 guardedProcedure era (harmless — isMod doesn't require it).
    user: { id: userId, isModerator, onboarding: 0x1f } as never,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: false, isBlue: false, isGreen: false, isGreenSession: false } as never,
    track: undefined,
  };
}

function anonCtx() {
  return {
    acceptableOrigin: true,
    user: undefined,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: false, isBlue: false, isGreen: false, isGreenSession: false } as never,
    track: undefined,
  };
}

beforeEach(() => {
  mockListUserSubscriptions.mockReset();
  mockListAvailable.mockReset();
  mockUpsertSubscription.mockReset();
  mockDeleteSubscription.mockReset();
  mockInstallOnModel.mockReset();
  mockUpdateSettings.mockReset();
  mockToggleEnabled.mockReset();
  mockDbReadAppBlockFindUnique.mockReset();
  mockDbWriteModelFindUnique.mockReset();
  mockDbWriteSubscriptionFindUnique.mockReset();
  mockIsAppBlocksEnabled.mockReset();
  mockIsAppBlocksEnabled.mockImplementation(async () => true);
});

describe('blocks.listMySubscriptions (guarded)', () => {
  it('forwards the authed user id to the service', async () => {
    mockListUserSubscriptions.mockResolvedValue([]);
    const caller = blocksRouter.createCaller(authedCtx(42) as never);
    await caller.listMySubscriptions();
    expect(mockListUserSubscriptions).toHaveBeenCalledWith(42);
  });

  it('rejects anon viewers with UNAUTHORIZED', async () => {
    const caller = blocksRouter.createCaller(anonCtx() as never);
    await expect(caller.listMySubscriptions()).rejects.toBeInstanceOf(TRPCError);
    expect(mockListUserSubscriptions).not.toHaveBeenCalled();
  });

  // GA-relax (gotcha #66): the manage-page reflection queries are now
  // protectedProcedure (not moderatorProcedure) — a logged-in non-mod reads
  // their OWN subscriptions, since /apps/activity is reachable by any user the
  // per-user appBlocks flag admits. Scoped to ctx.user.id, so no cross-user read.
  it('allows a non-mod authed viewer — returns their own subscriptions', async () => {
    mockListUserSubscriptions.mockResolvedValue([]);
    const caller = blocksRouter.createCaller(authedCtx(7, false) as never);
    await caller.listMySubscriptions();
    expect(mockListUserSubscriptions).toHaveBeenCalledWith(7);
  });

  it('returns an empty list when the appBlocks flag is off (fail-soft on query)', async () => {
    mockIsAppBlocksEnabled.mockImplementation(async () => false);
    const caller = blocksRouter.createCaller(authedCtx(42) as never);
    const out = await caller.listMySubscriptions();
    expect(out).toEqual([]);
    expect(mockListUserSubscriptions).not.toHaveBeenCalled();
  });
});

describe('blocks.listAvailable (public)', () => {
  it('returns empty when the appBlocks flag is off', async () => {
    mockIsAppBlocksEnabled.mockImplementation(async () => false);
    const caller = blocksRouter.createCaller(anonCtx() as never);
    const out = await caller.listAvailable({ limit: 20 });
    expect(out).toEqual({ items: [], nextCursor: undefined });
    expect(mockListAvailable).not.toHaveBeenCalled();
  });

  it('forwards query/slot/limit input to the service (moderator caller)', async () => {
    mockListAvailable.mockResolvedValue({ items: [], nextCursor: undefined });
    // Phase 2: marketplace listing is moderator-only — a mod caller reaches
    // the service.
    const caller = blocksRouter.createCaller(authedCtx(42) as never);
    await caller.listAvailable({
      query: 'generate',
      slotId: 'model.sidebar_top',
      limit: 5,
    });
    // PAGE-ONLY LAUNCH GATE: the router passes a second `launchOnly` arg =
    // `!isModerator`. For this MODERATOR caller it's `false` (grandfather — sees
    // everything).
    expect(mockListAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'generate', slotId: 'model.sidebar_top', limit: 5 }),
      false,
      // 3rd arg = redCapable (NSFW-app-red-only; no host header → false).
      false
    );
  });

  it('🔴 returns empty for a NON-MOD caller even with the flag ON (post-#263 widen)', async () => {
    // The service applies no per-listing visibility, so the procedure is moderator-only
    // regardless of `app-blocks-enabled`; a widened flag must not reach the service.
    mockListAvailable.mockResolvedValue({
      items: [{ id: 'ab_testers' }, { id: 'ab_private' }],
      nextCursor: undefined,
    });
    mockIsAppBlocksEnabled.mockImplementation(async () => true);
    const caller = blocksRouter.createCaller(authedCtx(42, false) as never);
    const out = await caller.listAvailable({ limit: 20 });
    expect(out).toEqual({ items: [], nextCursor: undefined });
    expect(mockListAvailable).not.toHaveBeenCalled();
  });

  it('returns empty for a non-mod caller (Phase 2 internal-only gate)', async () => {
    // The gate IS the mod-segmented `app-blocks-enabled` flag (no separate
    // isModerator belt by design), so a non-mod caller sees it OFF -> gated.
    // Simulate that here (mirrors the anon flag-off sibling above); without it
    // the default mock returns the flag ON and the caller wrongly reaches the
    // service.
    mockIsAppBlocksEnabled.mockImplementation(async () => false);
    const caller = blocksRouter.createCaller(authedCtx(42, false) as never);
    const out = await caller.listAvailable({ limit: 20 });
    expect(out).toEqual({ items: [], nextCursor: undefined });
    expect(mockListAvailable).not.toHaveBeenCalled();
  });

  it('returns empty for an anon caller (Phase 2 internal-only gate)', async () => {
    // The mod-segmented flag is OFF for an anon caller -> gated to empty.
    mockIsAppBlocksEnabled.mockImplementation(async () => false);
    const caller = blocksRouter.createCaller(anonCtx() as never);
    const out = await caller.listAvailable({ limit: 20 });
    expect(out).toEqual({ items: [], nextCursor: undefined });
    expect(mockListAvailable).not.toHaveBeenCalled();
  });
});

describe('blocks.upsertSubscription (guarded)', () => {
  it('rejects anon viewers with UNAUTHORIZED', async () => {
    const caller = blocksRouter.createCaller(anonCtx() as never);
    await expect(
      caller.upsertSubscription({
        appBlockId: 'ab_x',
        scope: 'viewer_personal',
        targetModelTypes: null,
        targetBaseModels: null,
        settings: {},
      })
    ).rejects.toBeInstanceOf(TRPCError);
    expect(mockUpsertSubscription).not.toHaveBeenCalled();
  });

  it('rejects when the app block is not found', async () => {
    mockDbReadAppBlockFindUnique.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(authedCtx(42) as never);
    await expect(
      caller.upsertSubscription({
        appBlockId: 'ab_missing',
        scope: 'viewer_personal',
        targetModelTypes: null,
        targetBaseModels: null,
        settings: {},
      })
    ).rejects.toThrow();
    expect(mockUpsertSubscription).not.toHaveBeenCalled();
  });

  it('rejects when the app block is not approved', async () => {
    mockDbReadAppBlockFindUnique.mockResolvedValue({ blockId: 'g', status: 'pending' });
    const caller = blocksRouter.createCaller(authedCtx(42) as never);
    await expect(
      caller.upsertSubscription({
        appBlockId: 'ab_x',
        scope: 'viewer_personal',
        targetModelTypes: null,
        targetBaseModels: null,
        settings: {},
      })
    ).rejects.toBeInstanceOf(TRPCError);
  });

  it('passes manifest-validated settings to the service (publisher-scoped field)', async () => {
    // W3 v0: settings validation is manifest-driven (validateBlockSettings),
    // not a hardcoded per-blockId map. The app must declare the field — here a
    // publisher-scoped number with a [0,1000] range — for it to survive into the
    // forwarded payload. A publisher_* scope writes the `publisher` side, so the
    // field's scope must be `publisher`.
    mockDbReadAppBlockFindUnique.mockResolvedValue({
      blockId: 'generate-from-model',
      status: 'approved',
      approvedScopes: ['ai:write:budgeted'],
      manifest: {
        settings: {
          buzz_budget_per_gen: {
            type: 'number',
            scope: 'publisher',
            label: 'Buzz budget per generation',
            description: 'Max Buzz spent per generation',
            min: 0,
            max: 1000,
          },
        },
      },
    });
    mockUpsertSubscription.mockResolvedValue({ id: 'bus_new' });
    const caller = blocksRouter.createCaller(authedCtx(42) as never);
    await caller.upsertSubscription({
      appBlockId: 'ab_x',
      scope: 'publisher_all_my_models',
      targetModelTypes: ['LORA'],
      targetBaseModels: null,
      settings: { buzz_budget_per_gen: 50 },
    });
    expect(mockUpsertSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 42,
        appBlockId: 'ab_x',
        scope: 'publisher_all_my_models',
        targetModelTypes: ['LORA'],
        targetBaseModels: null,
        settings: { buzz_budget_per_gen: 50 },
        enabled: true,
      })
    );
  });

  it('rejects settings that violate the manifest field range (out-of-range buzz budget)', async () => {
    // viewer_personal writes the `viewer` side, so the manifest field must be
    // viewer-scoped to apply. 99_999 exceeds the declared max → BAD_REQUEST.
    mockDbReadAppBlockFindUnique.mockResolvedValue({
      blockId: 'generate-from-model',
      status: 'approved',
      approvedScopes: ['ai:write:budgeted'],
      manifest: {
        settings: {
          buzz_budget_per_gen: {
            type: 'number',
            scope: 'viewer',
            label: 'Buzz budget per generation',
            description: 'Max Buzz spent per generation',
            min: 0,
            max: 1000,
          },
        },
      },
    });
    const caller = blocksRouter.createCaller(authedCtx(42) as never);
    await expect(
      caller.upsertSubscription({
        appBlockId: 'ab_x',
        scope: 'viewer_personal',
        targetModelTypes: null,
        targetBaseModels: null,
        settings: { buzz_budget_per_gen: 99_999 },
      })
    ).rejects.toThrow();
    expect(mockUpsertSubscription).not.toHaveBeenCalled();
  });
});

describe('blocks.deleteSubscription (guarded)', () => {
  it('rejects anon viewers with UNAUTHORIZED', async () => {
    const caller = blocksRouter.createCaller(anonCtx() as never);
    await expect(caller.deleteSubscription({ subscriptionId: 'bus_x' })).rejects.toBeInstanceOf(
      TRPCError
    );
    expect(mockDeleteSubscription).not.toHaveBeenCalled();
  });

  it('forwards subscriptionId + userId to the service', async () => {
    const caller = blocksRouter.createCaller(authedCtx(42) as never);
    const out = await caller.deleteSubscription({ subscriptionId: 'bus_x' });
    expect(out).toEqual({ ok: true });
    expect(mockDeleteSubscription).toHaveBeenCalledWith({
      subscriptionId: 'bus_x',
      userId: 42,
    });
  });
});

/**
 * Layer 1 (App Blocks launch gate-lift) — the six own-data INSTALL procedures
 * (installOnModel, updateSettings, toggleEnabled, getInstallConfig,
 * upsertSubscription, deleteSubscription) were widened
 * `moderatorProcedure → protectedProcedure`, keeping `.use(enforceAppBlocksFlag)`.
 *
 * The change is INERT until the Flipt segment widen because the flag stays
 * mod-segmented: a non-mod sees the flag OFF → `enforceAppBlocksFlag` throws
 * UNAUTHORIZED before the body. Once the segment widens (flag ON for a non-mod),
 * the procedure is OWNER-SCOPED — a non-mod OWNER can act; a non-mod NON-owner
 * is rejected; per-user writes stamp `ctx.user.id` (never input).
 *
 * upsertSubscription/deleteSubscription/installOnModel were previously asserted
 * as FORBIDDEN-for-non-mod here (the old Phase-2 mod gate). That belt is gone by
 * design for these own-data procs; the coverage now lives in the
 * 'Layer 1 — install procs widened to protectedProcedure' describe below.
 *
 * Developer soft-launch (Phase B): the own-data DEVELOPER reads getMyRevenue /
 * getMyApps moved `moderatorProcedure → appDeveloperProcedure` (the
 * `appBlocksAuthor` capability). A plain non-mod with no cohort grant still
 * resolves the capability OFF (static mod-only fallback) → FORBIDDEN, so the
 * assertions below are unchanged. The mod-REVIEW queue procs
 * (listPendingRequests / approveRequest) STAY `moderatorProcedure` — the guard
 * that a non-mod can never review/curate others' apps.
 */
describe('soft-launch — developer + mod-review procs reject a plain non-mod (FORBIDDEN)', () => {
  function nonMod() {
    return blocksRouter.createCaller(authedCtx(42, false) as never);
  }

  it('listPendingRequests (mod queue, stays mod-only) → FORBIDDEN', async () => {
    await expect(nonMod().listPendingRequests({ limit: 20 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('approveRequest (mod-only review/curation, unchanged) → FORBIDDEN', async () => {
    await expect(nonMod().approveRequest({ publishRequestId: 'pubreq_x' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('getMyRevenue (author-gated) → FORBIDDEN for a non-cohort non-mod', async () => {
    await expect(nonMod().getMyRevenue({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('getMyApps (author-gated) → FORBIDDEN for a non-cohort non-mod', async () => {
    await expect(nonMod().getMyApps()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

/**
 * Layer 1 (App Blocks launch gate-lift) — the six own-data INSTALL procedures
 * were widened `moderatorProcedure → protectedProcedure` while KEEPING
 * `.use(enforceAppBlocksFlag)`. For each we assert the three invariants that make
 * the swap safe + provably inert:
 *
 *   (a) non-mod OWNER + flag ON  → succeeds (owner-scoped, not mod-scoped);
 *   (b) non-mod NON-owner + flag ON → authorization error (owner check holds);
 *   (c) flag OFF → blocked (UNAUTHORIZED on mutations / empty-soft on the query),
 *       which is the LIVE state for every non-mod today (mod-segmented flag) —
 *       hence the change is inert until the Flipt segment widen.
 *
 * `fakePerUserFlag` mirrors the live mod-segmented `app-blocks-enabled` rule
 * (ON iff the caller is a moderator) for the (c) cases; the (a)/(b) cases force
 * the flag ON to model the post-widen world.
 */
function fakePerUserFlag(opts?: { user?: { isModerator?: boolean } }) {
  return Promise.resolve(!!opts?.user?.isModerator);
}

describe('Layer 1 — install procs widened to protectedProcedure (owner-scoped, inert until flip)', () => {
  const OWNER_ID = 100;
  const OTHER_ID = 200;

  describe('installOnModel', () => {
    const input = { modelId: 7, appBlockId: 'ab_x', slotId: 'model.sidebar_top' as const };

    // PAGE-ONLY LAUNCH GATE: installOnModel only ever targets a MODEL slot, which
    // is a non-launch slot — so a non-mod OWNER is now rejected even with the
    // flag ON + owning the model (the launch gate is layered ON TOP of the owner
    // check). This supersedes the pre-launch-gate "(a) non-mod OWNER installs".
    it('(a) non-mod OWNER + flag ON → FORBIDDEN (model slot is non-launch), never installs', async () => {
      mockDbWriteModelFindUnique.mockResolvedValue({ userId: OWNER_ID });
      mockInstallOnModel.mockResolvedValue({ id: 'install_1' });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.installOnModel(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockInstallOnModel).not.toHaveBeenCalled();
    });

    // GRANDFATHER: a MODERATOR can still install a model slot (the live mod-only
    // generate-from-model path is untouched).
    it('(a-mod) MODERATOR + flag ON → installs (grandfather; model slot allowed for mods)', async () => {
      mockDbWriteModelFindUnique.mockResolvedValue({ userId: OWNER_ID });
      mockInstallOnModel.mockResolvedValue({ id: 'install_1' });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, true) as never);
      await caller.installOnModel(input);
      expect(mockInstallOnModel).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 7, appBlockId: 'ab_x', installedByUserId: OWNER_ID })
      );
    });

    // `{"s":"…"}` is 8 bytes of framing; each 日 is 3 UTF-8 bytes.
    it('caps install settings at 4096 UTF-8 bytes', async () => {
      mockDbWriteModelFindUnique.mockResolvedValue({ userId: OWNER_ID });
      mockInstallOnModel.mockResolvedValue({ id: 'install_1' });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, true) as never);
      const settings = (extra: string) => ({ s: '日'.repeat(1_362) + extra });
      await caller.installOnModel({ ...input, settings: settings('ab') });
      expect(mockInstallOnModel).toHaveBeenCalledTimes(1);
      await expect(
        caller.installOnModel({ ...input, settings: settings('abc') })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('settings exceeds 4KB'),
      });
      expect(mockInstallOnModel).toHaveBeenCalledTimes(1);
    });

    it('(b) non-mod NON-owner + flag ON → UNAUTHORIZED, never installs', async () => {
      mockDbWriteModelFindUnique.mockResolvedValue({ userId: OWNER_ID });
      const caller = blocksRouter.createCaller(authedCtx(OTHER_ID, false) as never);
      await expect(caller.installOnModel(input)).rejects.toBeInstanceOf(TRPCError);
      expect(mockInstallOnModel).not.toHaveBeenCalled();
    });

    it('(c) flag OFF (live for a non-mod) → UNAUTHORIZED before the body, never installs', async () => {
      mockIsAppBlocksEnabled.mockImplementation(fakePerUserFlag);
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.installOnModel(input)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(mockDbWriteModelFindUnique).not.toHaveBeenCalled();
      expect(mockInstallOnModel).not.toHaveBeenCalled();
    });
  });

  describe('updateSettings', () => {
    const input = { blockInstanceId: 'bus_pinned', settings: { foo: 'bar' } };

    it('(a) non-mod OWNER + flag ON → updates (resolves model → owner check passes)', async () => {
      mockDbWriteSubscriptionFindUnique.mockResolvedValue({ targetModelIds: [7] });
      mockDbWriteModelFindUnique.mockResolvedValue({ userId: OWNER_ID });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      const out = await caller.updateSettings(input);
      expect(out).toEqual({ ok: true });
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ blockInstanceId: 'bus_pinned', modelId: 7 })
      );
    });

    it('(b) non-mod NON-owner + flag ON → UNAUTHORIZED, never updates', async () => {
      mockDbWriteSubscriptionFindUnique.mockResolvedValue({ targetModelIds: [7] });
      mockDbWriteModelFindUnique.mockResolvedValue({ userId: OWNER_ID });
      const caller = blocksRouter.createCaller(authedCtx(OTHER_ID, false) as never);
      await expect(caller.updateSettings(input)).rejects.toBeInstanceOf(TRPCError);
      expect(mockUpdateSettings).not.toHaveBeenCalled();
    });

    it('(c) flag OFF (live for a non-mod) → UNAUTHORIZED before the body', async () => {
      mockIsAppBlocksEnabled.mockImplementation(fakePerUserFlag);
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.updateSettings(input)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(mockDbWriteSubscriptionFindUnique).not.toHaveBeenCalled();
      expect(mockUpdateSettings).not.toHaveBeenCalled();
    });
  });

  describe('toggleEnabled', () => {
    const input = { blockInstanceId: 'bus_pinned', enabled: false };

    it('(a) non-mod OWNER + flag ON → toggles (owner check on resolved model)', async () => {
      mockDbWriteSubscriptionFindUnique.mockResolvedValue({
        appBlockId: 'ab_x',
        slotId: 'model.sidebar_top',
        targetModelIds: [7],
      });
      mockDbWriteModelFindUnique.mockResolvedValue({ userId: OWNER_ID });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      const out = await caller.toggleEnabled(input);
      expect(out).toEqual({ ok: true });
      expect(mockToggleEnabled).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 7, appBlockId: 'ab_x', enabled: false })
      );
    });

    it('(b) non-mod NON-owner + flag ON → UNAUTHORIZED before mutating', async () => {
      mockDbWriteSubscriptionFindUnique.mockResolvedValue({
        appBlockId: 'ab_x',
        slotId: 'model.sidebar_top',
        targetModelIds: [7],
      });
      mockDbWriteModelFindUnique.mockResolvedValue({ userId: OWNER_ID });
      const caller = blocksRouter.createCaller(authedCtx(OTHER_ID, false) as never);
      await expect(caller.toggleEnabled(input)).rejects.toBeInstanceOf(TRPCError);
      expect(mockToggleEnabled).not.toHaveBeenCalled();
    });

    it('(c) flag OFF (live for a non-mod) → UNAUTHORIZED before the body', async () => {
      mockIsAppBlocksEnabled.mockImplementation(fakePerUserFlag);
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.toggleEnabled(input)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(mockDbWriteSubscriptionFindUnique).not.toHaveBeenCalled();
      expect(mockToggleEnabled).not.toHaveBeenCalled();
    });
  });

  describe('upsertSubscription', () => {
    const input = {
      appBlockId: 'ab_x',
      scope: 'viewer_personal' as const,
      targetModelTypes: null,
      targetBaseModels: null,
      settings: {},
    };

    // PAGE-ONLY LAUNCH GATE: a MODEL-slot app (manifest has no page) is a
    // non-launch app, so a non-mod is rejected even with the flag ON. This
    // supersedes the pre-launch-gate "(a) non-mod OWNER upserts". See the
    // page-app sibling below for what the gate does NOT reject.
    it('(a) non-mod + flag ON + MODEL-slot app → FORBIDDEN (non-launch app), never upserts', async () => {
      mockDbReadAppBlockFindUnique.mockResolvedValue({
        blockId: 'g',
        status: 'approved',
        approvedScopes: [],
        manifest: {}, // model app (no page field)
      });
      mockUpsertSubscription.mockResolvedValue({ id: 'bus_new' });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.upsertSubscription(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockUpsertSubscription).not.toHaveBeenCalled();
    });

    // GRANDFATHER: a MODERATOR can still subscribe to a model-slot app, stamping
    // ctx.user.id (NOT input). Keeps the pre-launch-gate owner-scoping invariant.
    it('(a-mod) MODERATOR + flag ON + model app → upserts, stamping ctx.user.id (NOT input)', async () => {
      mockDbReadAppBlockFindUnique.mockResolvedValue({
        blockId: 'g',
        status: 'approved',
        approvedScopes: [],
        manifest: {},
      });
      mockUpsertSubscription.mockResolvedValue({ id: 'bus_new' });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, true) as never);
      await caller.upsertSubscription(input);
      // userId is stamped server-side from the session, never from input.
      expect(mockUpsertSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ userId: OWNER_ID, appBlockId: 'ab_x' })
      );
    });

    /**
     * CHARACTERISATION TEST — pins what the ROUTER gate does.
     * `assertLaunchAppForCaller` reduces to `if (declaresPage) return`, because
     * `app.page` is in `LAUNCH_SLOT_IDS` and so `isLaunchSlot(PAGE_SLOT_ID)` is a
     * constant `true`. So a non-mod is admitted through to the service for a
     * page app. The service is mocked here; the refusal that keeps a
     * `block_user_subscriptions` row from being written against a page-only
     * (stateless, no install slot) app lives in `BlockRegistry.upsertSubscription`
     * and is pinned in `block-registry.subscriptions.write.test.ts`.
     */
    it('(a-page) non-mod + flag ON + PAGE app → router ADMITS and forwards to the service', async () => {
      mockDbReadAppBlockFindUnique.mockResolvedValue({
        blockId: 'g',
        status: 'approved',
        approvedScopes: [],
        // The prod shape: declares a page, no targets at all.
        manifest: { page: { path: '/' } },
      });
      mockUpsertSubscription.mockResolvedValue({ id: 'bus_new' });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);

      await caller.upsertSubscription(input);

      expect(mockUpsertSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ userId: OWNER_ID, appBlockId: 'ab_x' })
      );
    });

    // The page gate reads `page.path` specifically — an empty path is not a
    // declaration, so this app is non-launch and a non-mod is rejected. Pins
    // that the admit branch is the PAGE one and not "any manifest at all".
    it('(a-page-empty) non-mod + flag ON + empty page.path → FORBIDDEN, never upserts', async () => {
      mockDbReadAppBlockFindUnique.mockResolvedValue({
        blockId: 'g',
        status: 'approved',
        approvedScopes: [],
        manifest: { page: { path: '' } },
      });
      mockUpsertSubscription.mockResolvedValue({ id: 'bus_new' });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.upsertSubscription(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockUpsertSubscription).not.toHaveBeenCalled();
    });

    it('(b) non-mod + flag ON + app NOT approved → BAD_REQUEST, never upserts', async () => {
      // The "owner" boundary for a per-user subscription is the approved-app gate
      // + the session-stamped userId; a non-approved app is rejected outright.
      mockDbReadAppBlockFindUnique.mockResolvedValue({ blockId: 'g', status: 'pending' });
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.upsertSubscription(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockUpsertSubscription).not.toHaveBeenCalled();
    });

    it('(c) flag OFF (live for a non-mod) → UNAUTHORIZED before the body', async () => {
      mockIsAppBlocksEnabled.mockImplementation(fakePerUserFlag);
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.upsertSubscription(input)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(mockDbReadAppBlockFindUnique).not.toHaveBeenCalled();
      expect(mockUpsertSubscription).not.toHaveBeenCalled();
    });
  });

  describe('deleteSubscription', () => {
    const input = { subscriptionId: 'bus_x' };

    it('(a) non-mod OWNER + flag ON → forwards subscriptionId + session userId to the owner-checking service', async () => {
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      const out = await caller.deleteSubscription(input);
      expect(out).toEqual({ ok: true });
      // The service rejects when existing.userId !== opts.userId; the router
      // always passes ctx.user.id (never an input userId), so a non-mod can only
      // delete their OWN subscription.
      expect(mockDeleteSubscription).toHaveBeenCalledWith({
        subscriptionId: 'bus_x',
        userId: OWNER_ID,
      });
    });

    it('(b) non-mod NON-owner + flag ON → service throws authorization, surfaced by the router', async () => {
      // Model the service-layer owner check (existing.userId !== opts.userId).
      mockDeleteSubscription.mockRejectedValue(
        new TRPCError({ code: 'UNAUTHORIZED', message: 'Not the subscription owner' })
      );
      const caller = blocksRouter.createCaller(authedCtx(OTHER_ID, false) as never);
      await expect(caller.deleteSubscription(input)).rejects.toBeInstanceOf(TRPCError);
      expect(mockDeleteSubscription).toHaveBeenCalledWith({
        subscriptionId: 'bus_x',
        userId: OTHER_ID,
      });
    });

    it('(c) flag OFF (live for a non-mod) → UNAUTHORIZED before the body', async () => {
      mockIsAppBlocksEnabled.mockImplementation(fakePerUserFlag);
      const caller = blocksRouter.createCaller(authedCtx(OWNER_ID, false) as never);
      await expect(caller.deleteSubscription(input)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(mockDeleteSubscription).not.toHaveBeenCalled();
    });
  });
});

describe('install and subscription writes while impersonating', () => {
  // A non-moderator owner reaches the install's model lookup; a moderator is waved past it.
  const as = (impersonatedBy?: number, isModerator = false) =>
    blocksRouter.createCaller({ ...authedCtx(100, isModerator), impersonatedBy } as never);

  it.each([
    {
      name: 'installOnModel',
      call: (c: ReturnType<typeof as>) =>
        c.installOnModel({ modelId: 7, appBlockId: 'ab_x', slotId: 'model.sidebar_top' }),
      firstRead: () => mockDbWriteModelFindUnique,
      isModerator: false,
    },
    {
      name: 'upsertSubscription',
      call: (c: ReturnType<typeof as>) =>
        c.upsertSubscription({
          appBlockId: 'ab_x',
          scope: 'publisher_all_my_models',
          targetModelTypes: ['LORA'],
          targetBaseModels: null,
          settings: {},
        }),
      firstRead: () => mockDbReadAppBlockFindUnique,
      isModerator: true,
    },
  ])(
    '$name refuses before it reads anything; the own session reads',
    async ({ call, firstRead, isModerator }) => {
      await expect(call(as(5, isModerator))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: "App permissions can't be changed while impersonating",
      });
      expect(firstRead()).not.toHaveBeenCalled();
      expect(mockInstallOnModel).not.toHaveBeenCalled();
      expect(mockUpsertSubscription).not.toHaveBeenCalled();

      await call(as(undefined, isModerator)).catch(() => undefined);
      expect(firstRead()).toHaveBeenCalled();
    }
  );
});

describe('install settings writes while impersonating', () => {
  const as = (impersonatedBy?: number) =>
    blocksRouter.createCaller({ ...authedCtx(100), impersonatedBy } as never);
  const pinnedInstall = { appBlockId: 'ab_x', slotId: 'model.sidebar_top', targetModelIds: [7] };
  const mockDbReadSubscriptionFindUnique = dbMock.dbRead.blockUserSubscription.findUnique;
  const mockDbWriteSubscriptionUpdate = dbMock.dbWrite.blockUserSubscription.update;
  const mockDbWriteQueryRaw = dbMock.dbWrite.$queryRaw;

  beforeEach(() => {
    mockDbWriteSubscriptionFindUnique.mockReset();
    mockDbWriteSubscriptionFindUnique.mockResolvedValue(pinnedInstall as never);
    mockDbReadSubscriptionFindUnique.mockReset();
    mockDbReadSubscriptionFindUnique.mockResolvedValue({
      id: 'sub_1',
      appBlockId: 'ab_x',
      userId: 100,
    } as never);
    mockDbWriteSubscriptionUpdate.mockReset();
    mockUninstallFromModel.mockReset();
    mockDbWriteQueryRaw.mockReset();
    mockDbWriteQueryRaw.mockResolvedValue([] as never);
  });

  it.each([
    {
      name: 'updateSettings',
      call: (c: ReturnType<typeof as>) =>
        c.updateSettings({ blockInstanceId: 'bi_1', settings: { theme: 'dark' } }),
      firstRead: () => mockDbWriteSubscriptionFindUnique,
      write: () => mockUpdateSettings,
    },
    {
      name: 'toggleEnabled',
      call: (c: ReturnType<typeof as>) =>
        c.toggleEnabled({ blockInstanceId: 'bi_1', enabled: true }),
      firstRead: () => mockDbWriteSubscriptionFindUnique,
      write: () => mockToggleEnabled,
    },
    {
      name: 'setSubscriptionPinnedVersion',
      call: (c: ReturnType<typeof as>) =>
        c.setSubscriptionPinnedVersion({ subscriptionId: 'sub_1', version: null }),
      firstRead: () => mockDbReadSubscriptionFindUnique,
      write: () => mockDbWriteSubscriptionUpdate,
    },
    {
      name: 'uninstallFromModel',
      call: (c: ReturnType<typeof as>) => c.uninstallFromModel({ blockInstanceId: 'bi_1' }),
      firstRead: () => mockDbWriteSubscriptionFindUnique,
      write: () => mockUninstallFromModel,
    },
    {
      name: 'deleteSubscription',
      call: (c: ReturnType<typeof as>) => c.deleteSubscription({ subscriptionId: 'sub_1' }),
      firstRead: () => mockDeleteSubscription,
      write: () => mockDeleteSubscription,
    },
    {
      name: 'revokeStorageImport',
      call: (c: ReturnType<typeof as>) =>
        c.revokeStorageImport({ appBlockId: 'ab_x', sourceAppBlockId: 'ab_src' }),
      firstRead: () => mockDbWriteQueryRaw,
      write: () => mockDbWriteQueryRaw,
    },
  ])(
    '$name refuses before it reads anything; the own session writes',
    async ({ call, firstRead, write }) => {
      await expect(call(as(5))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: "App settings can't be changed while impersonating",
      });
      expect(firstRead()).not.toHaveBeenCalled();
      expect(write()).not.toHaveBeenCalled();

      await call(as(undefined));
      expect(write()).toHaveBeenCalledTimes(1);
    }
  );

  // The cases above use a moderator caller, who skips the owner check; this pins a plain owner.
  it('a plain owner is refused while impersonated and updates their own install otherwise', async () => {
    mockDbWriteModelFindUnique.mockReset();
    mockDbWriteModelFindUnique.mockResolvedValue({ userId: 100 } as never);
    const owner = (impersonatedBy?: number) =>
      blocksRouter.createCaller({ ...authedCtx(100, false), impersonatedBy } as never);
    const update = (c: ReturnType<typeof owner>) =>
      c.updateSettings({ blockInstanceId: 'bi_1', settings: { theme: 'dark' } });

    await expect(update(owner(5))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDbWriteModelFindUnique).not.toHaveBeenCalled();
    expect(mockUpdateSettings).not.toHaveBeenCalled();

    await expect(update(owner())).resolves.toEqual({ ok: true });
    expect(mockDbWriteModelFindUnique).toHaveBeenCalledTimes(1);
    expect(mockUpdateSettings).toHaveBeenCalledTimes(1);
  });
});
