import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isFlipt: vi.fn(async () => false),
  isFliptSync: vi.fn((_key?: string): boolean | null => null),
  getFliptClientSync: vi.fn((): unknown => null),
  ensureFliptInitialized: vi.fn(async () => undefined),
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: mocks.isFlipt,
  isFliptSync: mocks.isFliptSync,
  ensureFliptInitialized: mocks.ensureFliptInitialized,
  getFliptClientSync: mocks.getFliptClientSync,
}));

import type * as FliptClient from '~/server/flipt/client';
import type { SessionUser } from '~/types/session';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';

/**
 * `modelPageDeferBelowFold` changes what the model page server-renders for whoever has it, so it
 * ships dark for everyone, moderators included, and only the `model-page-defer-below-fold` Flipt
 * rollout turns it on. `['mod']` would switch it on for every moderator the moment the code
 * deploys; `['public']` would switch it on for everyone whenever Flipt is unreachable.
 */
describe('modelPageDeferBelowFold is dark until Flipt turns it on', () => {
  const mod = { id: 9111, isModerator: true, tier: 'free' } as SessionUser;

  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off for a moderator and for an anonymous visitor when Flipt has no answer', async () => {
    const modFlags = await getFeatureFlagsAsync({ user: mod });
    // Control: the same moderator context does switch on a mod-available flag, so an absent flag
    // below is the declaration speaking, not a context that grants nothing.
    expect(modFlags.creatorShop).toBe(true);
    expect(modFlags.modelPageDeferBelowFold).toBeUndefined();

    const anonFlags = await getFeatureFlagsAsync({ host: 'civitai.com' });
    // Control: a public flag is on for the same anonymous context.
    expect(anonFlags.canWrite).toBe(true);
    expect(anonFlags.modelPageDeferBelowFold).toBeUndefined();
  });

  it('is on when its own Flipt key says so', async () => {
    // Key-aware, so a typo in `fliptKey` (the key the rollout is created under) turns this red.
    mocks.isFliptSync.mockImplementation(
      (key: string) => key === 'model-page-defer-below-fold' || null
    );
    // A different user: the registry caches per user.
    const tester = { id: 9313, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    expect(flags.modelPageDeferBelowFold).toBe(true);
  });
});

/**
 * `imageDetailOptimizedMain` swaps the image page's main image for an optimized variant, so it
 * ships dark for everyone and only the `image-detail-optimized-main` Flipt rollout turns it on.
 * It shares this file because the Flipt seam it needs is mocked here already. Decided in #13163.
 */
describe('imageDetailOptimizedMain is dark until Flipt turns it on', () => {
  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off for a moderator and for an anonymous visitor when Flipt has no answer', async () => {
    const mod = { id: 9121, isModerator: true, tier: 'free' } as SessionUser;
    const modFlags = await getFeatureFlagsAsync({ user: mod });
    // Control: the same context switches on a mod-available flag.
    expect(modFlags.creatorShop).toBe(true);
    expect(modFlags.imageDetailOptimizedMain).toBeUndefined();

    const anonFlags = await getFeatureFlagsAsync({ host: 'civitai.com' });
    // Control: a public flag is on for the same anonymous context.
    expect(anonFlags.canWrite).toBe(true);
    expect(anonFlags.imageDetailOptimizedMain).toBeUndefined();
  });

  it('is on when its own Flipt key says so', async () => {
    // Key-aware, so a typo in `fliptKey` turns this red.
    mocks.isFliptSync.mockImplementation(
      (key?: string) => key === 'image-detail-optimized-main' || null
    );
    const tester = { id: 9323, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    expect(flags.imageDetailOptimizedMain).toBe(true);
  });
});
