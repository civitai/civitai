import { beforeEach, describe, expect, it, vi } from 'vitest';

import { dbMock } from '~/__tests__/mocks/db.mock';
import { resolveDevPreviewMintGrant } from '~/server/services/blocks/dev-preview-mint.service';
import { estimateBudgetFields, exceedsBuzzBudget } from '~/server/services/blocks/estimate-budget';

/**
 * The App Assistant (and dev-tunnel) PREVIEW's per-call Buzz budget is the app's own declared
 * `page.buzzBudgetPerGen`, not the flat dev default.
 *
 * `resolveDevPreviewMintGrant` is what the preview mint (`tryDevTunnelScopedMint`,
 * `/api/v1/block-tokens`) signs: it runs the real resolver and returns the signed scopes and
 * budget. Before this, the mint passed no declared value, so every preview ran at 1000 and
 * refused a job its app declared a budget for (a Meshy step quoted ~1560 under a 5000 budget).
 *
 * The declared value comes from the SAME source as the scopes: the caller's own pending
 * manifest, or for an unsubmitted app (no manifest on the server) the dev-tunnel session's
 * `declaredBuzzBudget`, which the authenticated starter sent from the local manifest.
 *
 * Fixtures are pairwise distinct and no constant of the rule (default 1000, cap 5000), so a
 * hardcoded literal cannot pass: 3210 under the cap, 7777 over it, 999 as the session value a
 * pending app must ignore.
 */

const mockDb = dbMock.dbWrite;
const SPEND = 'ai:write:budgeted';

/** A brand-new (unclaimed, never-submitted) slug: no owned row, no foreign row, no pending row. */
function brandNew() {
  mockDb.appBlock.findFirst.mockResolvedValue(null);
  mockDb.appBlock.findUnique.mockResolvedValue(null);
  mockDb.appBlockPublishRequest.findFirst.mockResolvedValue(null);
}

/** The caller's own pending submission, with this manifest. */
function ownPending(manifest: Record<string, unknown>) {
  mockDb.appBlock.findFirst.mockResolvedValue(null);
  mockDb.appBlock.findUnique.mockResolvedValue(null);
  mockDb.appBlockPublishRequest.findFirst.mockResolvedValue({ submittedByUserId: 555, manifest });
}

/** The grant for an unsubmitted app whose session declared `declaredBuzzBudget`. */
function brandNewGrant(declaredBuzzBudget: number | undefined, over: { muted?: boolean } = {}) {
  brandNew();
  return resolveDevPreviewMintGrant({
    slug: 'brand-new',
    userId: 555,
    tunnel: { grantedScopes: [SPEND], declaredBuzzBudget },
    unsubmittedSpendAllowed: true,
    muted: over.muted ?? false,
  });
}

describe('resolveDevPreviewMintGrant: the preview mint signs the app’s declared budget', () => {
  beforeEach(() => vi.clearAllMocks());

  it('an unsubmitted app: the session’s declared 3210 is the signed per-call budget', async () => {
    const grant = await brandNewGrant(3210);
    expect(grant?.buzzBudget).toBe(3210);
    expect(grant?.granted).toContain(SPEND);
  });

  it('an unsubmitted app: a declared 7777 is clamped to the cap, 5000', async () => {
    expect((await brandNewGrant(7777))?.buzzBudget).toBe(5000);
  });

  it('an unsubmitted app that declares none keeps the flat 1000', async () => {
    expect((await brandNewGrant(undefined))?.buzzBudget).toBe(1000);
  });

  it.each([12.5, 0, -3210, Number.NaN])(
    'an unsubmitted app declaring %j (not a positive integer) keeps the flat 1000',
    async (declared) => {
      expect((await brandNewGrant(declared))?.buzzBudget).toBe(1000);
    }
  );

  // INVARIANT GUARDS, not regression coverage: the declaration raises nothing without the
  // spend scope, which a mute and the unsubmitted-spend flag still withhold.
  it('a muted account gets no spend scope and no budget, whatever was declared', async () => {
    const grant = await brandNewGrant(3210, { muted: true });
    expect(grant?.granted).not.toContain(SPEND);
    expect(grant?.buzzBudget).toBeUndefined();
  });

  it('with the unsubmitted-spend flag off there is no budget, whatever was declared', async () => {
    brandNew();
    const grant = await resolveDevPreviewMintGrant({
      slug: 'brand-new',
      userId: 555,
      tunnel: { grantedScopes: [SPEND], declaredBuzzBudget: 3210 },
      unsubmittedSpendAllowed: false,
      muted: false,
    });
    expect(grant?.buzzBudget).toBeUndefined();
  });

  it('an own pending app: its server-read manifest’s 3210 is the budget, not the session’s 999', async () => {
    ownPending({ scopes: [SPEND], page: { buzzBudgetPerGen: 3210 } });
    const grant = await resolveDevPreviewMintGrant({
      slug: 'my-pending',
      userId: 555,
      tunnel: { grantedScopes: [SPEND], declaredBuzzBudget: 999 },
      unsubmittedSpendAllowed: false,
      muted: false,
    });
    expect(grant?.buzzBudget).toBe(3210);
  });

  it('an own pending app whose manifest declares none keeps 1000, even with a session 999', async () => {
    ownPending({ scopes: [SPEND] });
    const grant = await resolveDevPreviewMintGrant({
      slug: 'my-pending',
      userId: 555,
      tunnel: { grantedScopes: [SPEND], declaredBuzzBudget: 999 },
      unsubmittedSpendAllowed: false,
      muted: false,
    });
    expect(grant?.buzzBudget).toBe(1000);
  });

  it('an owned (non-ephemeral) app is not this mint’s: null', async () => {
    mockDb.appBlock.findFirst.mockResolvedValue({
      id: 'apb_owned',
      blockId: 'owned-app',
      appId: 'appblk-owned-app',
      status: 'pending',
      manifest: { scopes: [SPEND], page: { buzzBudgetPerGen: 3210 } },
      trustTier: 'unverified',
      contentRating: null,
    });
    const grant = await resolveDevPreviewMintGrant({
      slug: 'owned-app',
      userId: 555,
      tunnel: { grantedScopes: [SPEND], declaredBuzzBudget: 3210 },
      unsubmittedSpendAllowed: true,
      muted: false,
    });
    expect(grant).toBeNull();
  });
});

describe('estimateBudgetFields', () => {
  it('flags a cost over the budget, with the budget', () => {
    expect(estimateBudgetFields(1560, 999)).toEqual({ overBudget: true, budget: 999 });
  });

  it('adds nothing to a cost within the budget', () => {
    expect(estimateBudgetFields(1560, 3210)).toEqual({});
    // The boundary: a cost equal to the budget passes the submit's `ceiling > budget` gate.
    expect(estimateBudgetFields(1560, 1560)).toEqual({});
  });

  it('flags exactly where the submit gates refuse: 1560 over 1559, not over 1560', () => {
    expect(exceedsBuzzBudget(1560, 1559)).toBe(true);
    expect(estimateBudgetFields(1560, 1559)).toEqual({ overBudget: true, budget: 1559 });
    expect(exceedsBuzzBudget(1560, 1560)).toBe(false);
    expect(estimateBudgetFields(1560, 1560)).toEqual({});
  });

  it('flags any cost when there is no budget (a read-only or editor token)', () => {
    expect(estimateBudgetFields(0, 0)).toEqual({ overBudget: true, budget: 0 });
  });
});
