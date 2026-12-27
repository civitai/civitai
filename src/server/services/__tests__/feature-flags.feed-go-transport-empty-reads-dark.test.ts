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
 * The followed-announcements and contest-details transport flags
 * (`feedGoTransportFollowedAnnouncements`, `feedGoTransportContestDetails`) each move a signed-in browser's procedure to `/api/trpc-go`, so
 * each ships dark for everyone, moderators included, and only its own Flipt key turns it on: no other
 * transport key turns it on, and it turns none of them (or its sibling) on.
 */
const CHROME = {
  feedGoTransportFollowedAnnouncements: 'feed-go-transport-followed-announcements',
  feedGoTransportContestDetails: 'feed-go-transport-contest-details',
} as const;

// Every other transport flag on main, with its Flipt key.
const OTHER_TRANSPORT_FLAGS = {
  feedGoTransport: 'feed-go-transport',
  feedGoTransportModelGetAll: 'feed-go-transport-model-getall',
  feedGoTransportInfinite: 'feed-go-transport-infinite',
  feedGoTransportRemixCards: 'feed-go-transport-remix-cards',
  feedGoTransportResourceSelect: 'feed-go-transport-resource-select',
  feedGoTransportHomeBlock: 'feed-go-transport-home-block',
  feedGoTransportCommentSection: 'feed-go-transport-comment-section',
  feedGoTransportRemixVisibility: 'feed-go-transport-remix-visibility',
  feedGoTransportUserCreator: 'feed-go-transport-user-creator',
  feedGoTransportActiveSales: 'feed-go-transport-active-sales',
  feedGoTransportStorylinePosts: 'feed-go-transport-storyline-posts',
  feedGoTransportStickerPlacements: 'feed-go-transport-sticker-placements',
  feedGoTransportVotableTags: 'feed-go-transport-votable-tags',
  feedGoTransportEngagedModels: 'feed-go-transport-engaged-models',
  feedGoTransportDonationGoal: 'feed-go-transport-donation-goal',
  feedGoTransportGenerationData: 'feed-go-transport-generation-data',
  feedGoTransportPlacementSpace: 'feed-go-transport-placement-space',
  feedGoTransportCheckNotifications: 'feed-go-transport-check-notifications',
  feedGoTransportLiveNow: 'feed-go-transport-live-now',
  feedGoTransportSiteStatus: 'feed-go-transport-site-status',
  feedGoTransportBugLatest: 'feed-go-transport-bug-latest',
  feedGoTransportChatUnreadCount: 'feed-go-transport-chat-unread-count',
  feedGoTransportDismissedAnnouncements: 'feed-go-transport-dismissed-announcements',
  feedGoTransportFreeStanding: 'feed-go-transport-free-standing',
  feedGoTransportSearchHydration: 'feed-go-transport-search-hydration',
  feedGoTransportEntityCollaborators: 'feed-go-transport-entity-collaborators',
  feedGoTransportAuctions: 'feed-go-transport-auctions',
  feedGoTransportModelAssociated: 'feed-go-transport-model-associated',
} as const;

type FlagName = keyof typeof CHROME | keyof typeof OTHER_TRANSPORT_FLAGS;

describe('the followed-announcements and contest-details transport flags are dark until their own Flipt key turns each on', () => {
  afterEach(() => {
    mocks.isFliptSync.mockReset();
    mocks.isFliptSync.mockImplementation(() => null);
  });

  it('are off for a moderator and for an anonymous visitor when Flipt has no answer', async () => {
    const mod = { id: 9691, isModerator: true, tier: 'free' } as SessionUser;
    const modFlags = await getFeatureFlagsAsync({ user: mod });
    // Control: the same moderator context does switch on a mod-available flag.
    expect(modFlags.creatorShop).toBe(true);
    const anonFlags = await getFeatureFlagsAsync({ host: 'civitai.com' });
    // Control: a public flag is on for the same anonymous context.
    expect(anonFlags.canWrite).toBe(true);
    for (const flag of Object.keys(CHROME) as (keyof typeof CHROME)[]) {
      expect(modFlags[flag], flag).toBeUndefined();
      expect(anonFlags[flag], flag).toBeUndefined();
    }
  });

  it('the other transport keys on turn none of them on', async () => {
    const keys = new Set<string>(Object.values(OTHER_TRANSPORT_FLAGS));
    mocks.isFliptSync.mockImplementation((key?: string) => (key && keys.has(key)) || null);
    const tester = { id: 9692, isModerator: false, tier: 'free' } as SessionUser;
    const flags = await getFeatureFlagsAsync({ user: tester });
    // Control: every other transport flag did read its key as on.
    for (const flag of Object.keys(OTHER_TRANSPORT_FLAGS) as FlagName[])
      expect(flags[flag], flag).toBe(true);
    for (const flag of Object.keys(CHROME) as FlagName[]) expect(flags[flag], flag).toBeFalsy();
  });

  // A distinct viewer per flag: the flags are resolved per user, so one tester shared by the two
  // cases would read the first case's answer.
  let nextId = 9693;
  for (const [flag, key] of Object.entries(CHROME) as [keyof typeof CHROME, string][]) {
    it(`${flag} is on when its own key (${key}) says so, and turns no other transport flag on`, async () => {
      // Key-aware, so a typo in `fliptKey` (the key the rollout is created under) turns this red.
      mocks.isFliptSync.mockImplementation((k?: string) => k === key || null);
      const tester = { id: nextId++, isModerator: false, tier: 'free' } as SessionUser;
      const flags = await getFeatureFlagsAsync({ user: tester });
      expect(flags[flag]).toBe(true);
      for (const other of [
        ...Object.keys(CHROME),
        ...Object.keys(OTHER_TRANSPORT_FLAGS),
      ] as FlagName[])
        if (other !== flag) expect(flags[other], other).toBeFalsy();
    });
  }
});
