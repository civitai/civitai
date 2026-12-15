import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isFlipt: vi.fn(async () => false),
  isFliptSync: vi.fn((_key: string): boolean | null => null),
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
 * `shellModels` gates `GET /api/page-data/models/[id]/[[...slug]]` and the `civ-shell-models`
 * route cookie that makes a model-page request eligible for its static shell. It ships dark for
 * everyone, moderators included: `['mod']` here would open it for every moderator the moment the
 * code deploys, and keep it open whenever Flipt is down.
 */
describe('shellModels is dark until Flipt turns it on', () => {
  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off for a moderator when Flipt has no answer', async () => {
    const mod = { id: 9111, isModerator: true, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: mod });
    // Control: the same moderator context switches on a mod-available flag, so the absence below
    // is the declaration speaking, not a context that grants nothing.
    expect(flags.creatorShop).toBe(true);
    expect(flags.shellModels).toBeUndefined();
  });

  it('is off for a signed-in member and for an anonymous visitor when Flipt has no answer', async () => {
    const member = { id: 9212, isModerator: false, tier: 'free' } as SessionUser;
    expect((await getFeatureFlagsAsync({ user: member })).shellModels).toBeUndefined();
    expect((await getFeatureFlagsAsync({})).shellModels).toBeUndefined();
  });

  it('is on only when its own Flipt key says so', async () => {
    // A user per evaluation: the evaluated set is memoised per user for a few seconds.
    const imagesTester = { id: 9313, isModerator: false, tier: 'free' } as SessionUser;
    const modelsTester = { id: 9314, isModerator: false, tier: 'free' } as SessionUser;
    // The images shell's key does not open the models shell.
    mocks.isFliptSync.mockImplementation((key: string) => key === 'shell-images' || null);
    const imagesOn = await getFeatureFlagsAsync({ user: imagesTester });
    expect(imagesOn.shellImages).toBe(true);
    expect(imagesOn.shellModels).toBeUndefined();
    // Key-aware, so a typo in `fliptKey` leaves the flag off and turns this red.
    mocks.isFliptSync.mockImplementation((key: string) => key === 'shell-models' || null);
    expect((await getFeatureFlagsAsync({ user: modelsTester })).shellModels).toBe(true);
  });
});

/**
 * `shellModelsMaster` is the model shell's own kill switch, read with no user (`shellRefusal`
 * evaluates flags for the host alone). Dark and fail-closed: absent from Flipt, it is off.
 */
describe('shellModelsMaster is dark until Flipt turns it on', () => {
  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off with no user and for a moderator when Flipt has no answer', async () => {
    expect(
      (await getFeatureFlagsAsync({ host: 'shell-models-master-1.test' })).shellModelsMaster
    ).toBeUndefined();
    const mod = { id: 9411, isModerator: true, tier: 'free' } as SessionUser;
    expect((await getFeatureFlagsAsync({ user: mod })).shellModelsMaster).toBeUndefined();
  });

  it('is on only for its own key, and shell-master does not turn it on', async () => {
    mocks.isFliptSync.mockImplementation((key: string) => key === 'shell-master' || null);
    const masterOnly = await getFeatureFlagsAsync({ host: 'shell-models-master-2.test' });
    expect(masterOnly.shellMaster).toBe(true);
    expect(masterOnly.shellModelsMaster).toBeUndefined();
    mocks.isFliptSync.mockImplementation((key: string) => key === 'shell-models-master' || null);
    expect(
      (await getFeatureFlagsAsync({ host: 'shell-models-master-3.test' })).shellModelsMaster
    ).toBe(true);
  });
});
