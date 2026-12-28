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
 * `feedGoTransportGenerationData` moves a signed-in browser's `image.getGenerationData` to
 * `/api/trpc-go`, so it ships dark for everyone, moderators included, and only its own Flipt key turns it
 * on. Its key is its own, so the other transport flags never turn it on, and it turns none of them on.
 */
describe('feedGoTransportGenerationData is dark until its own Flipt key turns it on', () => {
  const mod = { id: 9461, isModerator: true, tier: 'free' } as SessionUser;

  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('is off for a moderator and for an anonymous visitor when Flipt has no answer', async () => {
    const modFlags = await getFeatureFlagsAsync({ user: mod });
    // Control: the same moderator context does switch on a mod-available flag.
    expect(modFlags.creatorShop).toBe(true);
    expect(modFlags.feedGoTransportGenerationData).toBeUndefined();

    const anonFlags = await getFeatureFlagsAsync({ host: 'civitai.com' });
    // Control: a public flag is on for the same anonymous context.
    expect(anonFlags.canWrite).toBe(true);
    expect(anonFlags.feedGoTransportGenerationData).toBeUndefined();
  });

  it('the other transport keys on do not turn it on', async () => {
    mocks.isFliptSync.mockImplementation(
      (key?: string) =>
        key === 'feed-go-transport' ||
        key === 'feed-go-transport-model-getall' ||
        key === 'feed-go-transport-infinite' ||
        key === 'feed-go-transport-remix-cards' ||
        key === 'feed-go-transport-resource-select' ||
        key === 'feed-go-transport-home-block' ||
        key === 'feed-go-transport-comment-section' ||
        key === 'feed-go-transport-remix-visibility' ||
        key === 'feed-go-transport-user-creator' ||
        key === 'feed-go-transport-active-sales' ||
        key === 'feed-go-transport-storyline-posts' ||
        key === 'feed-go-transport-sticker-placements' ||
        key === 'feed-go-transport-votable-tags' ||
        key === 'feed-go-transport-engaged-models' ||
        key === 'feed-go-transport-donation-goal' ||
        key === 'feed-go-transport-placement-space' ||
        key === 'feed-go-transport-check-notifications' ||
        key === 'feed-go-transport-live-now' ||
        key === 'feed-go-transport-site-status' ||
        key === 'feed-go-transport-bug-latest' ||
        key === 'feed-go-transport-chat-unread-count' ||
        key === 'feed-go-transport-dismissed-announcements' ||
        key === 'feed-go-transport-free-standing' ||
        key === 'feed-go-transport-search-hydration' ||
        key === 'feed-go-transport-entity-collaborators' ||
        key === 'feed-go-transport-auctions' ||
        key === 'feed-go-transport-followed-announcements' ||
        key === 'feed-go-transport-contest-details' ||
        key === 'feed-go-transport-model-associated' ||
        null
    );
    const tester = { id: 9462, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    // Control: every other transport flag did read its key as on (the sixteen on main).
    expect(flags.feedGoTransport).toBe(true);
    expect(flags.feedGoTransportModelGetAll).toBe(true);
    expect(flags.feedGoTransportInfinite).toBe(true);
    expect(flags.feedGoTransportRemixCards).toBe(true);
    expect(flags.feedGoTransportResourceSelect).toBe(true);
    expect(flags.feedGoTransportHomeBlock).toBe(true);
    expect(flags.feedGoTransportCommentSection).toBe(true);
    expect(flags.feedGoTransportRemixVisibility).toBe(true);
    expect(flags.feedGoTransportUserCreator).toBe(true);
    expect(flags.feedGoTransportActiveSales).toBe(true);
    expect(flags.feedGoTransportStorylinePosts).toBe(true);
    expect(flags.feedGoTransportStickerPlacements).toBe(true);
    expect(flags.feedGoTransportVotableTags).toBe(true);
    expect(flags.feedGoTransportEngagedModels).toBe(true);
    expect(flags.feedGoTransportDonationGoal).toBe(true);
    expect(flags.feedGoTransportPlacementSpace).toBe(true);
    expect(flags.feedGoTransportCheckNotifications).toBe(true);
    expect(flags.feedGoTransportLiveNow).toBe(true);
    expect(flags.feedGoTransportSiteStatus).toBe(true);
    expect(flags.feedGoTransportBugLatest).toBe(true);
    expect(flags.feedGoTransportChatUnreadCount).toBe(true);
    expect(flags.feedGoTransportDismissedAnnouncements).toBe(true);
    expect(flags.feedGoTransportFreeStanding).toBe(true);
    expect(flags.feedGoTransportSearchHydration).toBe(true);
    expect(flags.feedGoTransportEntityCollaborators).toBe(true);
    expect(flags.feedGoTransportAuctions).toBe(true);
    expect(flags.feedGoTransportFollowedAnnouncements).toBe(true);
    expect(flags.feedGoTransportContestDetails).toBe(true);
    expect(flags.feedGoTransportModelAssociated).toBe(true);
    expect(flags.feedGoTransportGenerationData).toBeFalsy();
  });

  it('is on when its own Flipt key says so, and turns no other transport flag on', async () => {
    // Key-aware, so a typo in `fliptKey` (the key the rollout is created under) turns this red.
    mocks.isFliptSync.mockImplementation(
      (key?: string) => key === 'feed-go-transport-generation-data' || null
    );
    const tester = { id: 9463, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    expect(flags.feedGoTransportGenerationData).toBe(true);
    // The other transport flags stay off on the same answer.
    expect(flags.feedGoTransport).toBeFalsy();
    expect(flags.feedGoTransportModelGetAll).toBeFalsy();
    expect(flags.feedGoTransportInfinite).toBeFalsy();
    expect(flags.feedGoTransportRemixCards).toBeFalsy();
    expect(flags.feedGoTransportResourceSelect).toBeFalsy();
    expect(flags.feedGoTransportHomeBlock).toBeFalsy();
    expect(flags.feedGoTransportCommentSection).toBeFalsy();
    expect(flags.feedGoTransportRemixVisibility).toBeFalsy();
    expect(flags.feedGoTransportUserCreator).toBeFalsy();
    expect(flags.feedGoTransportActiveSales).toBeFalsy();
    expect(flags.feedGoTransportStorylinePosts).toBeFalsy();
    expect(flags.feedGoTransportStickerPlacements).toBeFalsy();
    expect(flags.feedGoTransportVotableTags).toBeFalsy();
    expect(flags.feedGoTransportEngagedModels).toBeFalsy();
    expect(flags.feedGoTransportDonationGoal).toBeFalsy();
    expect(flags.feedGoTransportPlacementSpace).toBeFalsy();
    expect(flags.feedGoTransportCheckNotifications).toBeFalsy();
    expect(flags.feedGoTransportLiveNow).toBeFalsy();
    expect(flags.feedGoTransportSiteStatus).toBeFalsy();
    expect(flags.feedGoTransportBugLatest).toBeFalsy();
    expect(flags.feedGoTransportChatUnreadCount).toBeFalsy();
    expect(flags.feedGoTransportDismissedAnnouncements).toBeFalsy();
    expect(flags.feedGoTransportFreeStanding).toBeFalsy();
    expect(flags.feedGoTransportSearchHydration).toBeFalsy();
    expect(flags.feedGoTransportEntityCollaborators).toBeFalsy();
    expect(flags.feedGoTransportAuctions).toBeFalsy();
    expect(flags.feedGoTransportFollowedAnnouncements).toBeFalsy();
    expect(flags.feedGoTransportContestDetails).toBeFalsy();
    expect(flags.feedGoTransportModelAssociated).toBeFalsy();
  });
});
