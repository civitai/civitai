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
 * `feedGoTransportHomeBlock` moves a signed-in browser's `homeBlock.getHomeBlock` to `/api/trpc-go`, so
 * it ships dark for everyone, moderators included, and only its own Flipt key
 * (`feed-go-transport-home-block`) turns it on; the three feed transport keys never do.
 */
describe('feedGoTransportHomeBlock is dark until its own Flipt key turns it on', () => {
  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off for a moderator and for an anonymous visitor when Flipt has no answer', async () => {
    const mod = { id: 9421, isModerator: true, tier: 'free' } as SessionUser;
    const modFlags = await getFeatureFlagsAsync({ user: mod });
    // Control: a mod-available flag is on for the same context.
    expect(modFlags.creatorShop).toBe(true);
    expect(modFlags.feedGoTransportHomeBlock).toBeUndefined();

    const anonFlags = await getFeatureFlagsAsync({ host: 'civitai.com' });
    expect(anonFlags.canWrite).toBe(true);
    expect(anonFlags.feedGoTransportHomeBlock).toBeUndefined();
  });

  it('the feed transport keys on do not turn it on', async () => {
    mocks.isFliptSync.mockImplementation(
      (key?: string) =>
        key === 'feed-go-transport' ||
        key === 'feed-go-transport-model-getall' ||
        key === 'feed-go-transport-infinite' ||
        null
    );
    const tester = { id: 9422, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    expect(flags.feedGoTransportInfinite).toBe(true); // control
    expect(flags.feedGoTransportHomeBlock).toBeFalsy();
  });

  it('its own key turns it on', async () => {
    mocks.isFliptSync.mockImplementation(
      (key?: string) => key === 'feed-go-transport-home-block' || null
    );
    const tester = { id: 9423, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    expect(flags.feedGoTransportHomeBlock).toBe(true);
  });
});
