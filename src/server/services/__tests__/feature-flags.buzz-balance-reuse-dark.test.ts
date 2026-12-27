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
 * `buzzBalanceReuse` lets a new load reuse a stored Buzz balance instead of calling
 * `buzz.getBuzzAccount`, so it ships dark for everyone, moderators included, and only its own Flipt
 * key turns it on (the calls/h A/B is cut by that key). Decision: #13007.
 */
describe('buzzBalanceReuse is dark until its own Flipt key turns it on', () => {
  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off for a moderator when Flipt has no answer', async () => {
    const mod = { id: 9451, isModerator: true, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: mod });
    // Control: the same moderator context does switch on a mod-available flag.
    expect(flags.creatorShop).toBe(true);
    expect(flags.buzzBalanceReuse).toBeFalsy();
  });

  it('is on when its own Flipt key says so', async () => {
    // Key-aware, so a typo in `fliptKey` (the key the rollout is created under) turns this red.
    mocks.isFliptSync.mockImplementation((key?: string) => key === 'buzz-balance-reuse' || null);
    const user = { id: 9452, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user });
    expect(flags.buzzBalanceReuse).toBe(true);
    // Another dark flag stays off on the same answer.
    expect(flags.paidMinorReviewRequests).toBeFalsy();
  });
});
