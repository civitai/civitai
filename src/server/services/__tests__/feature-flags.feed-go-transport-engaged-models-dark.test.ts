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

// Every other Go-transport flag and its Flipt key: turning all of them on must leave this one off.
const OTHER_TRANSPORT_FLAGS = {
  feedGoTransport: 'feed-go-transport',
  feedGoTransportModelGetAll: 'feed-go-transport-model-getall',
  feedGoTransportInfinite: 'feed-go-transport-infinite',
  feedGoTransportHomeBlock: 'feed-go-transport-home-block',
  feedGoTransportRemixCards: 'feed-go-transport-remix-cards',
  feedGoTransportResourceSelect: 'feed-go-transport-resource-select',
  feedGoTransportCommentSection: 'feed-go-transport-comment-section',
  feedGoTransportRemixVisibility: 'feed-go-transport-remix-visibility',
  feedGoTransportUserCreator: 'feed-go-transport-user-creator',
  feedGoTransportActiveSales: 'feed-go-transport-active-sales',
  feedGoTransportStorylinePosts: 'feed-go-transport-storyline-posts',
  feedGoTransportStickerPlacements: 'feed-go-transport-sticker-placements',
  feedGoTransportVotableTags: 'feed-go-transport-votable-tags',
  feedGoTransportDonationGoal: 'feed-go-transport-donation-goal',
  feedGoTransportGenerationData: 'feed-go-transport-generation-data',
  feedGoTransportLiveNow: 'feed-go-transport-live-now',
  feedGoTransportSiteStatus: 'feed-go-transport-site-status',
  feedGoTransportBugLatest: 'feed-go-transport-bug-latest',
  feedGoTransportChatUnreadCount: 'feed-go-transport-chat-unread-count',
  feedGoTransportDismissedAnnouncements: 'feed-go-transport-dismissed-announcements',
  feedGoTransportFreeStanding: 'feed-go-transport-free-standing',
  feedGoTransportSearchHydration: 'feed-go-transport-search-hydration',
  feedGoTransportEntityCollaborators: 'feed-go-transport-entity-collaborators',
  feedGoTransportAuctions: 'feed-go-transport-auctions',
  feedGoTransportFollowedAnnouncements: 'feed-go-transport-followed-announcements',
  feedGoTransportContestDetails: 'feed-go-transport-contest-details',
  feedGoTransportModelAssociated: 'feed-go-transport-model-associated',
  feedGoTransportPlacementSpace: 'feed-go-transport-placement-space',
  feedGoTransportCheckNotifications: 'feed-go-transport-check-notifications',
} as const;

/**
 * `feedGoTransportEngagedModels` moves a signed-in browser's `user.getEngagedModelsByIds` to
 * `/api/trpc-go`, so it ships dark for everyone, moderators included, and only its own Flipt key turns
 * it on. Its key is its own, so the other transport flags never turn it on.
 */
describe('feedGoTransportEngagedModels is dark until its own Flipt key turns it on', () => {
  const mod = { id: 9451, isModerator: true, tier: 'free' } as SessionUser;

  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off for a moderator and for an anonymous visitor when Flipt has no answer', async () => {
    const modFlags = await getFeatureFlagsAsync({ user: mod });
    // Control: the same moderator context does switch on a mod-available flag.
    expect(modFlags.creatorShop).toBe(true);
    expect(modFlags.feedGoTransportEngagedModels).toBeUndefined();

    const anonFlags = await getFeatureFlagsAsync({ host: 'civitai.com' });
    // Control: a public flag is on for the same anonymous context.
    expect(anonFlags.canWrite).toBe(true);
    expect(anonFlags.feedGoTransportEngagedModels).toBeUndefined();
  });

  it('every other transport key on does not turn it on', async () => {
    const keys = new Set<string>(Object.values(OTHER_TRANSPORT_FLAGS));
    mocks.isFliptSync.mockImplementation((key?: string) => (key && keys.has(key)) || null);
    const tester = { id: 9452, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    // Control: every other transport flag did read its key as on.
    for (const flag of Object.keys(OTHER_TRANSPORT_FLAGS))
      expect(flags[flag as keyof typeof flags], flag).toBe(true);
    expect(flags.feedGoTransportEngagedModels).toBeFalsy();
  });

  it('is on when its own Flipt key says so', async () => {
    // Key-aware, so a typo in `fliptKey` (the key the rollout is created under) turns this red.
    mocks.isFliptSync.mockImplementation(
      (key?: string) => key === 'feed-go-transport-engaged-models' || null
    );
    const tester = { id: 9453, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    expect(flags.feedGoTransportEngagedModels).toBe(true);
    // Every other transport flag stays off on the same answer.
    for (const flag of Object.keys(OTHER_TRANSPORT_FLAGS))
      expect(flags[flag as keyof typeof flags], flag).toBeFalsy();
  });
});
