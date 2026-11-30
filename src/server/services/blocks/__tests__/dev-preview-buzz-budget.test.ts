import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { dbMock } from '~/__tests__/mocks/db.mock';
import { BlockRegistry } from '~/server/services/block-registry.service';
import {
  clampTunnelDeclaredScopes,
  resolveDevBuzzBudget,
} from '~/server/services/blocks/dev-scoped-mint.service';
import { estimateBudgetFields } from '~/server/services/blocks/estimate-budget';

/**
 * The App Assistant (and dev-tunnel) PREVIEW's per-call Buzz budget is the app's own declared
 * `page.buzzBudgetPerGen`, not the flat dev default.
 *
 * The preview mint (`tryDevTunnelScopedMint`, `/api/v1/block-tokens`) signs
 * `resolveDevBuzzBudget(granted, undefined, app.manifestBuzzBudget)`, where `app` is this
 * resolver's answer. Before this, it passed no declared value, so every preview ran at 1000 and
 * refused a job its app declared a budget for (a Meshy step quoted ~1560 under a 5000 budget).
 *
 * The declared value comes from the SAME source as the scopes: the caller's own pending
 * manifest, or for an unsubmitted app (no manifest on the server) the dev-tunnel session's
 * `declaredBuzzBudget`, which the authenticated starter sent from the local manifest.
 *
 * Fixture values are no constant of the rule (default 1000, cap 5000), so a hardcoded literal
 * cannot pass: 3210 under the cap, 8765 over it.
 */

const mockDb = dbMock.dbRead;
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

/**
 * The budget the preview mint signs for a resolution, by the mint's own steps: the resolver's
 * scopes through the tunnel clamp, then `resolveDevBuzzBudget` with the resolver's declared
 * value. The call-site pin below holds the mint to exactly this call.
 */
async function previewBudget(
  slug: string,
  opts?: Parameters<typeof BlockRegistry.resolveDevPageBlockForAuthor>[2]
) {
  const app = await BlockRegistry.resolveDevPageBlockForAuthor(slug, 555, opts);
  if (!app) throw new Error('resolution refused');
  const granted = clampTunnelDeclaredScopes(app.scopes);
  return resolveDevBuzzBudget(granted, undefined, app.manifestBuzzBudget);
}

describe('the preview mint budget honours the app’s declared budget', () => {
  beforeEach(() => vi.clearAllMocks());

  it('an unsubmitted app: the session’s declared 3210 is the per-call budget', async () => {
    brandNew();
    const budget = await previewBudget('brand-new', {
      sessionGrantedScopes: [SPEND],
      sessionDeclaredBuzzBudget: 3210,
      unsubmittedSpendAllowed: true,
    });
    expect(budget).toBe(3210);
  });

  it('an unsubmitted app: a declared 8765 is clamped to the cap, 5000', async () => {
    brandNew();
    const budget = await previewBudget('brand-new', {
      sessionGrantedScopes: [SPEND],
      sessionDeclaredBuzzBudget: 8765,
      unsubmittedSpendAllowed: true,
    });
    expect(budget).toBe(5000);
  });

  it('an unsubmitted app that declares none keeps the flat 1000', async () => {
    brandNew();
    const budget = await previewBudget('brand-new', {
      sessionGrantedScopes: [SPEND],
      unsubmittedSpendAllowed: true,
    });
    expect(budget).toBe(1000);
  });

  it.each([12.5, 0, -3210, Number.NaN])(
    'an unsubmitted app declaring %j (not a positive integer) keeps the flat 1000',
    async (declared) => {
      brandNew();
      const budget = await previewBudget('brand-new', {
        sessionGrantedScopes: [SPEND],
        sessionDeclaredBuzzBudget: declared,
        unsubmittedSpendAllowed: true,
      });
      expect(budget).toBe(1000);
    }
  );

  // INVARIANT GUARD, not regression coverage: the budget raises nothing without the spend
  // scope, which the unsubmitted-spend flag still strips.
  it('with the unsubmitted-spend flag off there is no budget at all, whatever was declared', async () => {
    brandNew();
    const budget = await previewBudget('brand-new', {
      sessionGrantedScopes: [SPEND],
      sessionDeclaredBuzzBudget: 3210,
      unsubmittedSpendAllowed: false,
    });
    expect(budget).toBeUndefined();
  });

  it('an own pending app: its server-read manifest’s 3210 is the budget, not the session’s', async () => {
    ownPending({ scopes: [SPEND], page: { buzzBudgetPerGen: 3210 } });
    const budget = await previewBudget('my-pending', {
      sessionGrantedScopes: [SPEND],
      sessionDeclaredBuzzBudget: 999,
    });
    expect(budget).toBe(3210);
  });

  it('an own pending app whose manifest declares none keeps 1000, even with a session value', async () => {
    ownPending({ scopes: [SPEND] });
    const budget = await previewBudget('my-pending', {
      sessionGrantedScopes: [SPEND],
      sessionDeclaredBuzzBudget: 999,
    });
    expect(budget).toBe(1000);
  });
});

/**
 * 🔴 STRUCTURAL PIN on the mint's call sites, because the mint handler cannot be driven here
 * without mocking this repo's own modules. A LEDGER of every `resolveDevBuzzBudget(` call in
 * the block-token endpoint: it fails when one is added or removed, and when the preview mint's
 * call stops passing the resolver's declared value (the defect this file is about).
 */
describe('the block-token endpoint’s dev mints pass a declared budget', () => {
  const source = readFileSync(
    join(process.cwd(), 'src/pages/api/v1/block-tokens/index.ts'),
    'utf8'
  );
  const calls = [...source.matchAll(/resolveDevBuzzBudget\(([^)]*)\)/g)].map((m) =>
    m[1].replace(/\s+/g, ' ').trim()
  );

  it('every call, in file order', () => {
    expect(calls).toEqual([
      // tryDevTunnelScopedMint: the preview (ephemeral) mint.
      'granted, undefined, app.manifestBuzzBudget',
      // The owned non-approved mint.
      'granted, undefined, manifestBudget',
      // The private-run mint.
      'granted, undefined, manifestBudget',
    ]);
  });

  // The other half of the preview mint's wiring: the session's declared value must reach the
  // resolver, or `app.manifestBuzzBudget` is always undefined for an unsubmitted app.
  it('the preview mint hands the resolver the session’s declared budget', () => {
    const call = /resolveDevPageBlockForAuthor\(slug, userId, \{([^}]*)\}\)/.exec(source);
    expect(call?.[1].replace(/\s+/g, ' ').trim()).toBe(
      "db: 'write', sessionGrantedScopes: tunnel?.grantedScopes, " +
        'sessionDeclaredBuzzBudget: tunnel?.declaredBuzzBudget, unsubmittedSpendAllowed,'
    );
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

  it('flags any cost when there is no budget (a read-only or editor token)', () => {
    expect(estimateBudgetFields(0, 0)).toEqual({ overBudget: true, budget: 0 });
  });
});
