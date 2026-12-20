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
 * `feedGoTransportBatch` batches a signed-in browser's Go-transport calls with each other, so it ships
 * dark for everyone, moderators included, and only its own Flipt key turns it on: it is the batch's own
 * kill switch, independent of every procedure's transport flag (none of them turns it on, and it turns
 * none of them on).
 *
 * Decision: civitai #12596, apps/feed-go/DESIGN.md §38. Rollout: Flipt key `feed-go-transport-batch`,
 * created OFF in flipt-state #935, ramped only after FEED_GO_SERVE_TRPC_BATCH and the edge batch route.
 */
describe('feedGoTransportBatch is dark until its own Flipt key turns it on', () => {
  const mod = { id: 9461, isModerator: true, tier: 'free' } as SessionUser;

  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off for a moderator and for an anonymous visitor when Flipt has no answer', async () => {
    const modFlags = await getFeatureFlagsAsync({ user: mod });
    // Control: the same moderator context does switch on a mod-available flag.
    expect(modFlags.creatorShop).toBe(true);
    expect(modFlags.feedGoTransportBatch).toBeUndefined();

    const anonFlags = await getFeatureFlagsAsync({ host: 'civitai.com' });
    // Control: a public flag is on for the same anonymous context.
    expect(anonFlags.canWrite).toBe(true);
    expect(anonFlags.feedGoTransportBatch).toBeUndefined();
  });

  it('every transport key on, and the batching key on, do not turn it on', async () => {
    mocks.isFliptSync.mockImplementation(
      (key?: string) =>
        (key !== undefined &&
          key !== 'feed-go-transport-batch' &&
          (key.startsWith('feed-go-transport') || key === 'trpc-batching')) ||
        null
    );
    const tester = { id: 9462, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    // Control: transport flags did read their keys as on.
    expect(flags.feedGoTransportStickerPlacements).toBe(true);
    expect(flags.feedGoTransportVotableTags).toBe(true);
    expect(flags.feedGoTransportBatch).toBeFalsy();
  });

  it('is on when its own Flipt key says so, and turns no transport flag on', async () => {
    // Key-aware, so a typo in `fliptKey` (the key the rollout is created under) turns this red.
    mocks.isFliptSync.mockImplementation(
      (key?: string) => key === 'feed-go-transport-batch' || null
    );
    const tester = { id: 9463, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    expect(flags.feedGoTransportBatch).toBe(true);
    expect(flags.feedGoTransportStickerPlacements).toBeFalsy();
    expect(flags.feedGoTransportVotableTags).toBeFalsy();
    expect(flags.feedGoTransport).toBeFalsy();
  });
});
