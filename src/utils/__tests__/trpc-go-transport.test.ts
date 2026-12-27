import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import { prepareDestination } from 'next/dist/shared/lib/router/utils/prepare-destination';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CACHEABLE_PROCEDURES,
  NEVER_BATCH_PROCEDURES,
  setTrpcBatchingEnabled,
  shouldBatch,
  trpcVanilla,
} from '~/utils/trpc';
import {
  GO_TRANSPORT_PROCEDURES,
  GO_TRANSPORT_URL,
  setFeedGoTransportEnabled,
  setFeedGoTransportHomeBlockEnabled,
  setFeedGoTransportInfiniteEnabled,
  setFeedGoTransportModelGetAllEnabled,
  setFeedGoTransportRemixCardsEnabled,
  setFeedGoTransportResourceSelectEnabled,
  setFeedGoTransportCommentSectionEnabled,
  setFeedGoTransportRemixVisibilityEnabled,
  setFeedGoTransportUserCreatorEnabled,
  setFeedGoTransportActiveSalesEnabled,
  setFeedGoTransportDonationGoalEnabled,
  setFeedGoTransportGenerationDataEnabled,
  setFeedGoTransportStorylinePostsEnabled,
  setFeedGoTransportStickerPlacementsEnabled,
  setFeedGoTransportVotableTagsEnabled,
  setFeedGoTransportCheckNotificationsEnabled,
  setFeedGoTransportEngagedModelsEnabled,
  setFeedGoTransportPlacementSpaceEnabled,
  setFeedGoTransportLiveNowEnabled,
  setFeedGoTransportSiteStatusEnabled,
  setFeedGoTransportBugLatestEnabled,
  setFeedGoTransportChatUnreadCountEnabled,
  setFeedGoTransportDismissedAnnouncementsEnabled,
  setFeedGoTransportFreeStandingEnabled,
  setFeedGoTransportSearchHydrationEnabled,
  setFeedGoTransportEntityCollaboratorsEnabled,
  setFeedGoTransportAuctionsEnabled,
  setFeedGoTransportFollowedAnnouncementsEnabled,
  setFeedGoTransportContestDetailsEnabled,
  setFeedGoTransportModelAssociatedEnabled,
} from '~/utils/trpc-go-transport';

/**
 * WIRE-LEVEL coverage for the Go-transport flags (`feedGoTransport`, `feedGoTransportModelGetAll`,
 * `feedGoTransportInfinite`): with one on, a signed-in browser sends THAT procedure to
 * `/api/trpc-go/…` instead of `/api/trpc/…`; everything else is unchanged. Drives the real `trpcVanilla` link chain over a stubbed `fetch` and asserts on the URL it
 * actually requested, as trpc-block-token-transport.test.ts does.
 */

type Sent = { url: string; method: string };
let sent: Sent[] = [];

const FEED = 'image.getImagesAsPostsInfinite';
const FEED_INPUT = { modelId: 1, modelVersionId: 2, limit: 50 };
const ORDINARY = 'model.getById';
const ORDINARY_INPUT = { id: 1 };
const MODELS = 'model.getAll';
const MODELS_INPUT = { sort: 'Newest', limit: 20, browsingLevel: 1 };
const IMAGES = 'image.getInfinite';
const IMAGES_INPUT = { limit: 50, browsingLevel: 1, period: 'Week' };
const HOME_BLOCK = 'homeBlock.getHomeBlock';
const HOME_BLOCK_INPUT = { id: 101 };
const REMIX_CARDS = 'placement.getRemixGalleryCardSummaries';
const REMIX_CARDS_INPUT = { imageIds: [1, 2, 3], browsingLevel: 1 };
const RESOURCE_SELECT = 'model.getResourceSelect';
const RESOURCE_SELECT_INPUT = { tab: 'all', selectSource: 'generation', limit: 20 };
const COMMENT_SECTION = 'commentv3.getSection';
const COMMENT_SECTION_INPUT = { entityType: 'image', entityId: 12, sort: 'Oldest' };
const REMIX_VISIBILITY = 'placement.getRemixGalleryVisibility';
const REMIX_VISIBILITY_INPUT = { imageId: 42 };
const USER_CREATOR = 'user.getCreator';
const USER_CREATOR_INPUT = { id: 101 };
const ACTIVE_SALES = 'model.getActiveSales';
const ACTIVE_SALES_INPUT = { ids: [7, 8, 9] };
const DONATION_GOAL = 'modelVersion.donationGoal';
const DONATION_GOAL_INPUT = { id: 501 };
const GENERATION_DATA = 'image.getGenerationData';
const GENERATION_DATA_INPUT = { id: 601 };
const STORYLINE_POSTS = 'storyline.getForPosts';
const STORYLINE_POSTS_INPUT = { postIds: [7, 8, 9], browsingLevel: 1 };
const STICKERS = 'placement.getStickerPlacementsAndCounts';
const STICKERS_INPUT = { imageIds: [7, 8, 9] };
const VOTABLE_TAGS = 'tag.getVotableTags';
const VOTABLE_TAGS_INPUT = { id: 42, type: 'image' };
// No input: the procedure takes none, and authedCacheBypassLink sends a signed-in browser's as
// `{ authed: true }` (`{}` for a SHARED_EDGE_CACHE_PROCEDURES path).
const CHECK_NOTIFICATIONS = 'user.checkNotifications';
const ENGAGED_MODELS = 'user.getEngagedModelsByIds';
const ENGAGED_MODELS_INPUT = { modelIds: [7, 8, 9] };
const PLACEMENT_SPACE = 'placement.getSpace';
const PLACEMENT_SPACE_INPUT = { surface: 'sticker', targetType: 'image', targetId: 42 };
// The page chrome: no input (bug.getLatest's `domain` is stamped by the server), edge-cacheable, so
// never batched (CACHEABLE_PROCEDURES).
const LIVE_NOW = 'system.getLiveNow';
const SITE_STATUS = 'system.getSiteStatus';
const BUG_LATEST = 'bug.getLatest';
// The signed-in page chrome: no input (getDismissedAnnouncements' `domain` is stamped by the server),
// not edge-cacheable, so batch-eligible like the notification counts.
const CHAT_UNREAD = 'chat.getUnreadCount';
const DISMISSED = 'announcement.getDismissedAnnouncements';
// The sticker bar's free-placement allowance (signed in) and the search pages' avatars: neither
// edge-cacheable for a session, so batch-eligible in the cohort.
const FREE_STANDING = 'placement.getFreeStanding';
const FREE_STANDING_INPUT = { surface: 'sticker', targetType: 'image', targetId: 42 };
const SEARCH_HYDRATION = 'user.getSearchHydration';
const SEARCH_HYDRATION_INPUT = { ids: [7, 12, 30] };
// A post's collaborators (signed in) and the active auctions (signed in): neither edge-cacheable for a
// session, so batch-eligible in the cohort. auction.getAll takes no input.
const ENTITY_COLLABORATORS = 'entityCollaborator.get';
const ENTITY_COLLABORATORS_INPUT = { entityId: 501, entityType: 'Post' };
const AUCTIONS = 'auction.getAll';
// The bell's creator feed (signed in) and an image's contest entries (signed in): neither
// edge-cacheable for a session, so batch-eligible in the cohort.
const FOLLOWED_ANNOUNCEMENTS = 'announcement.getFollowedAnnouncements';
const FOLLOWED_ANNOUNCEMENTS_INPUT = { limit: 20 };
const CONTEST_DETAILS = 'image.getContestCollectionDetails';
const CONTEST_DETAILS_INPUT = { id: 9101 };
// A model page's Suggested Resources: not edge-cacheable, so batch-eligible in the cohort.
const ASSOCIATED = 'model.getAssociatedResourcesCardData';
const ASSOCIATED_INPUT = { fromId: 9001, type: 'Suggested', browsingLevel: 1 };
/**
 * The Go-transport procedures outside NEVER_BATCH_PROCEDURES: their callers decide batching while the
 * flag is off (the card summaries, the gallery visibility, the comment section, the sale badges, the
 * storyline pills, the sticker overlays, the image tags, the notification counts, the engaged-model
 * membership, the donation goal, the sticker space, the signed-in chrome and the Suggested Resources
 * batch in the cohort; the resource picker's callers pass skipBatch).
 */
const CALLER_BATCHED = new Set([
  REMIX_CARDS,
  RESOURCE_SELECT,
  COMMENT_SECTION,
  REMIX_VISIBILITY,
  ACTIVE_SALES,
  DONATION_GOAL,
  STORYLINE_POSTS,
  STICKERS,
  VOTABLE_TAGS,
  CHECK_NOTIFICATIONS,
  ENGAGED_MODELS,
  PLACEMENT_SPACE,
  CHAT_UNREAD,
  DISMISSED,
  FREE_STANDING,
  SEARCH_HYDRATION,
  ENTITY_COLLABORATORS,
  AUCTIONS,
  FOLLOWED_ANNOUNCEMENTS,
  CONTEST_DETAILS,
  ASSOCIATED,
]);

const allTransport = (enabled: boolean) => {
  setFeedGoTransportEnabled(enabled);
  setFeedGoTransportModelGetAllEnabled(enabled);
  setFeedGoTransportInfiniteEnabled(enabled);
  setFeedGoTransportHomeBlockEnabled(enabled);
  setFeedGoTransportRemixCardsEnabled(enabled);
  setFeedGoTransportResourceSelectEnabled(enabled);
  setFeedGoTransportCommentSectionEnabled(enabled);
  setFeedGoTransportRemixVisibilityEnabled(enabled);
  setFeedGoTransportUserCreatorEnabled(enabled);
  setFeedGoTransportActiveSalesEnabled(enabled);
  setFeedGoTransportDonationGoalEnabled(enabled);
  setFeedGoTransportGenerationDataEnabled(enabled);
  setFeedGoTransportStorylinePostsEnabled(enabled);
  setFeedGoTransportStickerPlacementsEnabled(enabled);
  setFeedGoTransportVotableTagsEnabled(enabled);
  setFeedGoTransportCheckNotificationsEnabled(enabled);
  setFeedGoTransportEngagedModelsEnabled(enabled);
  setFeedGoTransportPlacementSpaceEnabled(enabled);
  setFeedGoTransportLiveNowEnabled(enabled);
  setFeedGoTransportSiteStatusEnabled(enabled);
  setFeedGoTransportBugLatestEnabled(enabled);
  setFeedGoTransportChatUnreadCountEnabled(enabled);
  setFeedGoTransportDismissedAnnouncementsEnabled(enabled);
  setFeedGoTransportFreeStandingEnabled(enabled);
  setFeedGoTransportSearchHydrationEnabled(enabled);
  setFeedGoTransportEntityCollaboratorsEnabled(enabled);
  setFeedGoTransportAuctionsEnabled(enabled);
  setFeedGoTransportFollowedAnnouncementsEnabled(enabled);
  setFeedGoTransportContestDetailsEnabled(enabled);
  setFeedGoTransportModelAssociatedEnabled(enabled);
};

beforeEach(() => {
  sent = [];
  setTrpcBatchingEnabled(false);
  setFeedGoTransportEnabled(false);
  setFeedGoTransportModelGetAllEnabled(false);
  setFeedGoTransportInfiniteEnabled(false);
  setFeedGoTransportHomeBlockEnabled(false);
  setFeedGoTransportRemixCardsEnabled(false);
  setFeedGoTransportResourceSelectEnabled(false);
  setFeedGoTransportCommentSectionEnabled(false);
  setFeedGoTransportRemixVisibilityEnabled(false);
  setFeedGoTransportUserCreatorEnabled(false);
  setFeedGoTransportActiveSalesEnabled(false);
  setFeedGoTransportDonationGoalEnabled(false);
  setFeedGoTransportGenerationDataEnabled(false);
  setFeedGoTransportStorylinePostsEnabled(false);
  setFeedGoTransportStickerPlacementsEnabled(false);
  setFeedGoTransportVotableTagsEnabled(false);
  setFeedGoTransportCheckNotificationsEnabled(false);
  setFeedGoTransportEngagedModelsEnabled(false);
  setFeedGoTransportPlacementSpaceEnabled(false);
  setFeedGoTransportLiveNowEnabled(false);
  setFeedGoTransportSiteStatusEnabled(false);
  setFeedGoTransportBugLatestEnabled(false);
  setFeedGoTransportChatUnreadCountEnabled(false);
  setFeedGoTransportDismissedAnnouncementsEnabled(false);
  setFeedGoTransportFreeStandingEnabled(false);
  setFeedGoTransportSearchHydrationEnabled(false);
  setFeedGoTransportEntityCollaboratorsEnabled(false);
  setFeedGoTransportAuctionsEnabled(false);
  setFeedGoTransportFollowedAnnouncementsEnabled(false);
  setFeedGoTransportContestDetailsEnabled(false);
  setFeedGoTransportModelAssociatedEnabled(false);
  delete (globalThis as { window?: unknown }).window;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      sent.push({ url: String(url), method: (init?.method ?? 'GET').toUpperCase() });
      return new Response(JSON.stringify({ result: { data: { json: null } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
});

afterEach(() => {
  setTrpcBatchingEnabled(false);
  setFeedGoTransportEnabled(false);
  setFeedGoTransportModelGetAllEnabled(false);
  setFeedGoTransportInfiniteEnabled(false);
  setFeedGoTransportHomeBlockEnabled(false);
  setFeedGoTransportRemixCardsEnabled(false);
  setFeedGoTransportResourceSelectEnabled(false);
  setFeedGoTransportCommentSectionEnabled(false);
  setFeedGoTransportRemixVisibilityEnabled(false);
  setFeedGoTransportUserCreatorEnabled(false);
  setFeedGoTransportActiveSalesEnabled(false);
  setFeedGoTransportDonationGoalEnabled(false);
  setFeedGoTransportGenerationDataEnabled(false);
  setFeedGoTransportStorylinePostsEnabled(false);
  setFeedGoTransportStickerPlacementsEnabled(false);
  setFeedGoTransportVotableTagsEnabled(false);
  setFeedGoTransportCheckNotificationsEnabled(false);
  setFeedGoTransportEngagedModelsEnabled(false);
  setFeedGoTransportPlacementSpaceEnabled(false);
  setFeedGoTransportLiveNowEnabled(false);
  setFeedGoTransportSiteStatusEnabled(false);
  setFeedGoTransportBugLatestEnabled(false);
  setFeedGoTransportChatUnreadCountEnabled(false);
  setFeedGoTransportDismissedAnnouncementsEnabled(false);
  setFeedGoTransportFreeStandingEnabled(false);
  setFeedGoTransportSearchHydrationEnabled(false);
  setFeedGoTransportEntityCollaboratorsEnabled(false);
  setFeedGoTransportAuctionsEnabled(false);
  setFeedGoTransportFollowedAnnouncementsEnabled(false);
  setFeedGoTransportContestDetailsEnabled(false);
  setFeedGoTransportModelAssociatedEnabled(false);
  delete (globalThis as { window?: unknown }).window;
  vi.unstubAllGlobals();
});

async function callQuery(path: string, input?: Record<string, unknown>): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let node: any = trpcVanilla;
  for (const segment of path.split('.')) node = node[segment];
  try {
    await node.query(input);
  } catch {
    // Only the request matters.
  }
}

const signIn = () => {
  (globalThis as { window?: unknown }).window = { isAuthed: true };
};

// The path the edge route matches: the talos-infra IngressRoute feed-go routes exactly
// `/api/trpc-go/<procedure>` to the Go service, so this constant must stay that literal.
it('GO_TRANSPORT_URL is the edge route prefix /api/trpc-go', () => {
  expect(GO_TRANSPORT_URL).toBe('/api/trpc-go');
});

// Literal: each of these has its own flag and its own exact edge route; a procedure added or dropped
// here without its route (or route without it) must be a visible change.
it('the Go-transport procedures are exactly these thirty', () => {
  expect([...GO_TRANSPORT_PROCEDURES].sort()).toEqual([
    'announcement.getDismissedAnnouncements',
    'announcement.getFollowedAnnouncements',
    'auction.getAll',
    'bug.getLatest',
    'chat.getUnreadCount',
    'commentv3.getSection',
    'entityCollaborator.get',
    'homeBlock.getHomeBlock',
    'image.getContestCollectionDetails',
    'image.getGenerationData',
    'image.getImagesAsPostsInfinite',
    'image.getInfinite',
    'model.getActiveSales',
    'model.getAll',
    'model.getAssociatedResourcesCardData',
    'model.getResourceSelect',
    'modelVersion.donationGoal',
    'placement.getFreeStanding',
    'placement.getRemixGalleryCardSummaries',
    'placement.getRemixGalleryVisibility',
    'placement.getSpace',
    'placement.getStickerPlacementsAndCounts',
    'storyline.getForPosts',
    'system.getLiveNow',
    'system.getSiteStatus',
    'tag.getVotableTags',
    'user.checkNotifications',
    'user.getCreator',
    'user.getEngagedModelsByIds',
    'user.getSearchHydration',
  ]);
});

// A batched path names every procedure in it, and a route in front of the app sends a batch to the Go
// service only when every name is a Go-transport one, so no Go-transport procedure joins a /api/trpc
// batch while its own flag is on (it batches only with other Go-transport calls, behind
// feedGoTransportBatch: trpc-go-batch-transport.test.ts). The feed procedures are never batched
// at all (NEVER_BATCH_PROCEDURES, for their own reasons); homeBlock.getHomeBlock is never batched by
// being edge-cacheable (CACHEABLE_PROCEDURES, kept disjoint from NEVER_BATCH_PROCEDURES by
// trpc-batching.test.ts), and so is user.getCreator; the card summaries and the resource picker batch as their callers ask while
// their flag is off, so turning a flag on changes nothing for anyone outside its cohort.
it('no Go-transport procedure is batched while its flag is on', () => {
  (globalThis as { window?: unknown }).window = { isAuthed: true };
  setTrpcBatchingEnabled(true);
  const op = (path: string) => ({ type: 'query', path, input: { a: 1 }, context: {} });
  // Positive control: an ordinary procedure is batched in this cohort.
  expect(shouldBatch(op(ORDINARY))).toBe(true);
  expect(GO_TRANSPORT_PROCEDURES.size).toBeGreaterThan(0);
  allTransport(true);
  for (const path of GO_TRANSPORT_PROCEDURES) expect(shouldBatch(op(path)), path).toBe(false);
  allTransport(false);
  for (const path of CALLER_BATCHED) expect(shouldBatch(op(path)), path).toBe(true);
  expect(shouldBatch(op(HOME_BLOCK)), HOME_BLOCK).toBe(false);
  expect(shouldBatch(op(USER_CREATOR)), USER_CREATOR).toBe(false);
  // The page chrome is edge-cacheable: never batched, flag on or off.
  for (const path of [LIVE_NOW, SITE_STATUS, BUG_LATEST]) {
    expect(CACHEABLE_PROCEDURES.has(path), path).toBe(true);
    expect(shouldBatch(op(path)), path).toBe(false);
  }
  for (const path of GO_TRANSPORT_PROCEDURES)
    if (!CALLER_BATCHED.has(path) && !CACHEABLE_PROCEDURES.has(path))
      expect(NEVER_BATCH_PROCEDURES.has(path), path).toBe(true);
});

/**
 * The `next.config.mjs` rewrite that sends `GO_TRANSPORT_URL` back to `/api/trpc`. Reads the real
 * config export and runs Next's own path matcher, so the check is on what Next will serve, not on
 * the file's text. A wildcard source would make `/api/trpc-go/*` an alias of every procedure.
 */
describe('the /api/trpc-go rewrite', () => {
  type Rewrite = { source: string; destination: string };
  const loadRewrites = async (): Promise<Rewrite[]> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nextConfig = (await import('../../../next.config.mjs')).default as any;
    return (await nextConfig.rewrites()) as Rewrite[];
  };
  const goRewrites = (rewrites: Rewrite[]) =>
    rewrites.filter((r) => r.source.startsWith(`${GO_TRANSPORT_URL}/`));
  // The one batch source (`/api/trpc-go/:procedures(…)`); every other is one procedure's exact path.
  const isBatchSource = (r: Rewrite) => r.source.startsWith(`${GO_TRANSPORT_URL}/:`);
  const rewriteFor = (rewrites: Rewrite[], pathname: string) =>
    goRewrites(rewrites).find((r) => getPathMatch(r.source)(pathname) !== false);
  /**
   * Where Next sends `pathname?query` through the rewrite that matches it (Next's own code): the
   * destination's origin ('' for this app) and path, and the query it carries.
   */
  const rewrittenTo = (
    rewrites: Rewrite[],
    pathname: string,
    query: Record<string, string> = {}
  ) => {
    const r = rewriteFor(rewrites, pathname);
    if (!r) return undefined;
    const params = getPathMatch(r.source)(pathname) as Record<string, string>;
    const { parsedDestination, destQuery } = prepareDestination({
      appendParamsToQuery: false,
      destination: r.destination,
      params,
      query,
    });
    const origin = parsedDestination.hostname
      ? `${parsedDestination.protocol}//${parsedDestination.hostname}:${parsedDestination.port}`
      : '';
    return { url: `${origin}${parsedDestination.pathname}`, query: { ...destQuery } };
  };

  it('covers exactly GO_TRANSPORT_PROCEDURES, each back to its own /api/trpc path', async () => {
    const rewrites = goRewrites(await loadRewrites()).filter((r) => !isBatchSource(r));
    expect(rewrites.length).toBeGreaterThan(0);
    expect(rewrites.map((r) => r.source).sort()).toEqual(
      [...GO_TRANSPORT_PROCEDURES].map((p) => `${GO_TRANSPORT_URL}/${p}`).sort()
    );
    for (const p of GO_TRANSPORT_PROCEDURES) {
      expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${p}`)?.destination).toBe(`/api/trpc/${p}`);
    }
  });

  it('does not alias any other procedure under /api/trpc-go', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${FEED}`)).toBeDefined(); // positive control
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${ORDINARY}`)).toBeUndefined();
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/user.getSettings`)).toBeUndefined();
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${FEED},${ORDINARY}`)).toBeUndefined();
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${MODELS},${ORDINARY}`)).toBeUndefined();
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/model.getAllPagedSimple`)).toBeUndefined();
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${IMAGES},${ORDINARY}`)).toBeUndefined();
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/image.getInfiniteImages`)).toBeUndefined();
    expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/image.get`)).toBeUndefined();
  });

  describe('a batch (feedGoTransportBatch)', () => {
    const BATCH_QUERY = { batch: '1', input: '{"0":{"json":{"id":1}},"1":{"json":{"id":2}}}' };

    it('has exactly one batch source', async () => {
      expect(goRewrites(await loadRewrites()).filter(isBatchSource)).toHaveLength(1);
    });

    it('sends a comma list of Go-transport procedures to the same list under /api/trpc (literal paths)', async () => {
      const rewrites = await loadRewrites();
      // The request's own query (`batch`, `input`) is kept by Next on every rewrite, as the single
      // procedures' rely on; the destination adds none of its own.
      expect(
        rewrittenTo(
          rewrites,
          '/api/trpc-go/placement.getStickerPlacementsAndCounts,tag.getVotableTags',
          BATCH_QUERY
        )
      ).toEqual({
        url: '/api/trpc/placement.getStickerPlacementsAndCounts,tag.getVotableTags',
        query: {},
      });
      // Three names, a repeated one, and every Go-transport procedure at once.
      expect(
        rewrittenTo(
          rewrites,
          '/api/trpc-go/commentv3.getSection,placement.getSpace,commentv3.getSection'
        )?.url
      ).toBe('/api/trpc/commentv3.getSection,placement.getSpace,commentv3.getSection');
      const all = [...GO_TRANSPORT_PROCEDURES].join(',');
      expect(rewrittenTo(rewrites, `${GO_TRANSPORT_URL}/${all}`)?.url).toBe(`/api/trpc/${all}`);
    });

    it('does not rewrite a list naming any procedure that is not a Go-transport one', async () => {
      const rewrites = await loadRewrites();
      // Positive control: the same shape with only Go-transport names is rewritten.
      expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${STICKERS},${VOTABLE_TAGS}`)).toBeDefined();
      for (const list of [
        `${STICKERS},${ORDINARY}`,
        `${ORDINARY},${STICKERS}`,
        `${STICKERS},${VOTABLE_TAGS},${ORDINARY}`,
        `${STICKERS},user.getSettings`,
        `${STICKERS},tag.getVotableTagsX`,
        `${STICKERS},xtag.getVotableTags`,
        `${STICKERS},tag.getVotableTags/x`,
        `${STICKERS},tagXgetVotableTags`,
        `${STICKERS},`,
        `,${STICKERS}`,
        `${STICKERS},,${VOTABLE_TAGS}`,
        `${STICKERS};${VOTABLE_TAGS}`,
      ]) {
        expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${list}`), list).toBeUndefined();
      }
    });

    it('with FEED_GO_LOCAL_URL, goes to the local feed-go as the single paths do', async () => {
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('FEED_GO_LOCAL_URL', 'http://127.0.0.1:43123');
      try {
        expect(
          rewrittenTo(await loadRewrites(), `${GO_TRANSPORT_URL}/${STICKERS},${VOTABLE_TAGS}`)?.url
        ).toBe(`http://127.0.0.1:43123/api/trpc/${STICKERS},${VOTABLE_TAGS}`);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it('sends /api/trpc-go/image.getInfinite back to /api/trpc/image.getInfinite (literal paths)', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/image.getInfinite')?.destination).toBe(
      '/api/trpc/image.getInfinite'
    );
  });

  it('sends the remix card summaries back to /api/trpc (literal paths), and aliases nothing near them', async () => {
    const rewrites = await loadRewrites();
    expect(
      rewriteFor(rewrites, '/api/trpc-go/placement.getRemixGalleryCardSummaries')?.destination
    ).toBe('/api/trpc/placement.getRemixGalleryCardSummaries');
    expect(rewriteFor(rewrites, '/api/trpc-go/placement.getRemixGallery')).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/placement.getRemixGalleryCardSummaries,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the remix gallery visibility back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(
      rewriteFor(rewrites, '/api/trpc-go/placement.getRemixGalleryVisibility')?.destination
    ).toBe('/api/trpc/placement.getRemixGalleryVisibility');
    expect(rewriteFor(rewrites, '/api/trpc-go/placement.getRemixGallery')).toBeUndefined();
    expect(
      rewriteFor(rewrites, '/api/trpc-go/placement.getRemixGalleryFreeEligibility')
    ).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/placement.getRemixGalleryVisibility,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the resource picker back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/model.getResourceSelect')?.destination).toBe(
      '/api/trpc/model.getResourceSelect'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/model.getResourceSelectModels')).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/model.getResourceSelect,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the creator card back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getCreator')?.destination).toBe(
      '/api/trpc/user.getCreator'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getCreators')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getCreatorShopFees')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getById')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/user.getCreator,${ORDINARY}`)).toBeUndefined();
  });

  it('sends the notification counts back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.checkNotifications')?.destination).toBe(
      '/api/trpc/user.checkNotifications'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/user.checkNotificationsX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getNotificationSettings')).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/user.checkNotifications,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the image tags back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/tag.getVotableTags')?.destination).toBe(
      '/api/trpc/tag.getVotableTags'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/tag.getVotableTagsX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/tag.getTrending')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/tag.getVotableTags,${ORDINARY}`)).toBeUndefined();
  });

  it('sends the engaged-model membership back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getEngagedModelsByIds')?.destination).toBe(
      '/api/trpc/user.getEngagedModelsByIds'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getEngagedModelsByIdsX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getEngagedModelVersions')).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/user.getEngagedModelsByIds,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the page chrome back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    for (const p of [LIVE_NOW, SITE_STATUS, BUG_LATEST])
      expect(rewriteFor(rewrites, `/api/trpc-go/${p}`)?.destination).toBe(`/api/trpc/${p}`);
    expect(rewriteFor(rewrites, '/api/trpc-go/system.getLiveNowX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/system.getDbKV')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/system.getLiveFeatureFlags')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/bug.getAll')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/changelog.getLatest')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/bug.getLatest,${ORDINARY}`)).toBeUndefined();
  });

  it('sends the signed-in chrome back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    for (const p of [CHAT_UNREAD, DISMISSED])
      expect(rewriteFor(rewrites, `/api/trpc-go/${p}`)?.destination).toBe(`/api/trpc/${p}`);
    expect(rewriteFor(rewrites, '/api/trpc-go/chat.getUnreadCountX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/chat.getChatsForUser')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/chat.markAllAsRead')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/announcement.dismissAnnouncements')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/announcement.getAnnouncements')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/chat.getUnreadCount,${ORDINARY}`)).toBeUndefined();
  });

  it('sends the free-placement standing and the search hydration back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    for (const p of [FREE_STANDING, SEARCH_HYDRATION])
      expect(rewriteFor(rewrites, `/api/trpc-go/${p}`)?.destination).toBe(`/api/trpc/${p}`);
    expect(rewriteFor(rewrites, '/api/trpc-go/placement.getFreeStandingX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/placement.createFreePlacement')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getSearchHydrationX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/user.getSelfStatus')).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/user.getSearchHydration,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the post collaborators and the active auctions back to /api/trpc (literal paths), and aliases nothing near them', async () => {
    const rewrites = await loadRewrites();
    for (const p of [ENTITY_COLLABORATORS, AUCTIONS])
      expect(rewriteFor(rewrites, `/api/trpc-go/${p}`)?.destination).toBe(`/api/trpc/${p}`);
    expect(rewriteFor(rewrites, '/api/trpc-go/entityCollaborator.getX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/entityCollaborator.upsert')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/auction.getAllX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/auction.getBySlug')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/auction.getAll,${ORDINARY}`)).toBeUndefined();
  });

  it('sends the followed announcements and the contest details back to /api/trpc (literal paths), and aliases nothing near them', async () => {
    const rewrites = await loadRewrites();
    for (const p of [FOLLOWED_ANNOUNCEMENTS, CONTEST_DETAILS])
      expect(rewriteFor(rewrites, `/api/trpc-go/${p}`)?.destination).toBe(`/api/trpc/${p}`);
    expect(
      rewriteFor(rewrites, '/api/trpc-go/announcement.getFollowedAnnouncementsX')
    ).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/announcement.dismiss')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/image.getContestCollectionDetailsX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/image.get')).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/image.getContestCollectionDetails,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the Suggested Resources back to /api/trpc (literal path), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, `/api/trpc-go/${ASSOCIATED}`)?.destination).toBe(
      `/api/trpc/${ASSOCIATED}`
    );
    expect(rewriteFor(rewrites, `/api/trpc-go/${ASSOCIATED}X`)).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/model.getAssociatedResourcesSimple')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/model.findResourcesToAssociate')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/model.setAssociatedResources')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/${ASSOCIATED},${ORDINARY}`)).toBeUndefined();
    // A batch of only Go-transport procedures is rewritten as one list.
    expect(rewrittenTo(rewrites, `/api/trpc-go/${ASSOCIATED},${CHAT_UNREAD}`)?.url).toBe(
      `/api/trpc/${ASSOCIATED},${CHAT_UNREAD}`
    );
  });

  it('sends the generation data back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/image.getGenerationData')?.destination).toBe(
      '/api/trpc/image.getGenerationData'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/image.getGenerationDataX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/image.getPublicProcessData')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/generation.getGenerationData')).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/image.getGenerationData,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the donation goal back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/modelVersion.donationGoal')?.destination).toBe(
      '/api/trpc/modelVersion.donationGoal'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/modelVersion.donationGoalX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/modelVersion.getById')).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/modelVersion.donationGoal,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the sticker space back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/placement.getSpace')?.destination).toBe(
      '/api/trpc/placement.getSpace'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/placement.getSpaceRow')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/placement.getSpaceX')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/placement.getSpace,${ORDINARY}`)).toBeUndefined();
  });

  it('sends the sale badges back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/model.getActiveSales')?.destination).toBe(
      '/api/trpc/model.getActiveSales'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/model.getActiveSalesX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/model.getById')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/model.getActiveSales,${ORDINARY}`)).toBeUndefined();
  });

  it('sends the sticker overlays back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(
      rewriteFor(rewrites, '/api/trpc-go/placement.getStickerPlacementsAndCounts')?.destination
    ).toBe('/api/trpc/placement.getStickerPlacementsAndCounts');
    expect(rewriteFor(rewrites, '/api/trpc-go/placement.getStickerPlacements')).toBeUndefined();
    expect(
      rewriteFor(rewrites, '/api/trpc-go/placement.getStickerPlacementCounts')
    ).toBeUndefined();
    expect(
      rewriteFor(rewrites, `/api/trpc-go/placement.getStickerPlacementsAndCounts,${ORDINARY}`)
    ).toBeUndefined();
  });

  it('sends the storyline pills back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/storyline.getForPosts')?.destination).toBe(
      '/api/trpc/storyline.getForPosts'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/storyline.getForPostsX')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/storyline.getById')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/storyline.getForPosts,${ORDINARY}`)).toBeUndefined();
  });

  it('sends the comment section back to /api/trpc (literal paths), and aliases nothing near it', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/commentv3.getSection')?.destination).toBe(
      '/api/trpc/commentv3.getSection'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/commentv3.getSectionLock')).toBeUndefined();
    expect(rewriteFor(rewrites, '/api/trpc-go/commentv3.getReplies')).toBeUndefined();
    expect(rewriteFor(rewrites, `/api/trpc-go/commentv3.getSection,${ORDINARY}`)).toBeUndefined();
  });

  it('sends /api/trpc-go/model.getAll back to /api/trpc/model.getAll (literal paths)', async () => {
    const rewrites = await loadRewrites();
    expect(rewriteFor(rewrites, '/api/trpc-go/model.getAll')?.destination).toBe(
      '/api/trpc/model.getAll'
    );
    expect(rewriteFor(rewrites, '/api/trpc-go/image.getImagesAsPostsInfinite')?.destination).toBe(
      '/api/trpc/image.getImagesAsPostsInfinite'
    );
  });

  // Local dev: `pnpm dev` (scripts/dev-feed-go/launcher.mjs) sets FEED_GO_LOCAL_URL to its loopback
  // proxy in front of a local feed-go. `rewrites()` reads it per call, so each case sets it first.
  describe('with FEED_GO_LOCAL_URL (local dev feed-go)', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('sends each procedure to <local>/api/trpc/<procedure> (literal paths)', async () => {
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('FEED_GO_LOCAL_URL', 'http://127.0.0.1:43123');
      const rewrites = await loadRewrites();
      expect(rewriteFor(rewrites, '/api/trpc-go/image.getImagesAsPostsInfinite')?.destination).toBe(
        'http://127.0.0.1:43123/api/trpc/image.getImagesAsPostsInfinite'
      );
      expect(rewriteFor(rewrites, '/api/trpc-go/model.getAll')?.destination).toBe(
        'http://127.0.0.1:43123/api/trpc/model.getAll'
      );
      expect(rewriteFor(rewrites, '/api/trpc-go/image.getInfinite')?.destination).toBe(
        'http://127.0.0.1:43123/api/trpc/image.getInfinite'
      );
      // Still exact sources: no other procedure is aliased to feed-go.
      expect(rewriteFor(rewrites, `${GO_TRANSPORT_URL}/${ORDINARY}`)).toBeUndefined();
    });

    it('is ignored in production (a built app never carries it)', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('FEED_GO_LOCAL_URL', 'http://127.0.0.1:43123');
      const rewrites = await loadRewrites();
      expect(rewriteFor(rewrites, '/api/trpc-go/image.getImagesAsPostsInfinite')?.destination).toBe(
        '/api/trpc/image.getImagesAsPostsInfinite'
      );
    });

    it('is ignored unless it is a bare loopback http origin', async () => {
      vi.stubEnv('NODE_ENV', 'development');
      for (const url of [
        'http://feed-go.example.com:8080',
        'https://127.0.0.1:43123',
        'http://127.0.0.1',
        'http://127.0.0.1:43123/elsewhere',
        'http://user:pw@127.0.0.1:43123',
        'not a url',
      ]) {
        vi.stubEnv('FEED_GO_LOCAL_URL', url);
        const rewrites = await loadRewrites();
        expect(rewriteFor(rewrites, '/api/trpc-go/model.getAll')?.destination, url).toBe(
          '/api/trpc/model.getAll'
        );
      }
      // Positive control in the same loop shape: localhost and [::1] are honoured.
      vi.stubEnv('FEED_GO_LOCAL_URL', 'http://localhost:43124/');
      expect(rewriteFor(await loadRewrites(), '/api/trpc-go/model.getAll')?.destination).toBe(
        'http://localhost:43124/api/trpc/model.getAll'
      );
      vi.stubEnv('FEED_GO_LOCAL_URL', 'http://[::1]:43125');
      expect(rewriteFor(await loadRewrites(), '/api/trpc-go/model.getAll')?.destination).toBe(
        'http://[::1]:43125/api/trpc/model.getAll'
      );
    });
  });
});

describe('feedGoTransport', () => {
  it('OFF (the default): the feed goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(FEED, FEED_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain(`/api/trpc/${FEED}?`);
    expect(sent[0].url).not.toContain(GO_TRANSPORT_URL);
  });

  it('ON, signed in: the feed goes to the Go transport path as a GET', async () => {
    signIn();
    setFeedGoTransportEnabled(true);
    await callQuery(FEED, FEED_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain(`${GO_TRANSPORT_URL}/${FEED}?`);
    expect(sent[0].url).toContain('input=');
  });

  it('ON, signed in, in the batch cohort: still unbatched on the Go path', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    setFeedGoTransportEnabled(true);
    await callQuery(FEED, FEED_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain(`${GO_TRANSPORT_URL}/${FEED}?`);
    expect(sent[0].url).not.toContain('batch=1');
  });

  it('ON, signed out: the feed stays on /api/trpc (edge-cacheable path)', async () => {
    setFeedGoTransportEnabled(true);
    await callQuery(FEED, FEED_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain(`/api/trpc/${FEED}?`);
  });

  it('ON, signed in: other procedures are unaffected', async () => {
    signIn();
    setFeedGoTransportEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain(`/api/trpc/${ORDINARY}?`);
    expect(sent[0].url).not.toContain(GO_TRANSPORT_URL);
  });

  it('ON, signed in: an input too large for a GET stays on /api/trpc as POST', async () => {
    signIn();
    setFeedGoTransportEnabled(true);
    await callQuery(FEED, {
      ...FEED_INPUT,
      excludedTagIds: Array.from({ length: 800 }, (_, i) => i),
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('POST');
    expect(sent[0].url).not.toContain(GO_TRANSPORT_URL);
  });
});

/**
 * `feedGoTransportModelGetAll`: the same transport for `model.getAll`, behind its OWN flag. Literal
 * paths, so a change to the shared constants cannot move these expectations with them.
 */
describe('feedGoTransportModelGetAll', () => {
  it('OFF (the default): model.getAll goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(MODELS, MODELS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/model.getAll?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: model.getAll goes to /api/trpc-go/model.getAll as a GET', async () => {
    signIn();
    setFeedGoTransportModelGetAllEnabled(true);
    await callQuery(MODELS, MODELS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/model.getAll?');
    expect(sent[0].url).toContain('input=');
  });

  it('ON, signed in, in the batch cohort: still unbatched on the Go path', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    await callQuery(MODELS, MODELS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc-go/model.getAll?');
    expect(sent[0].url).not.toContain('batch=1');
  });

  it('OFF, in the batch cohort: model.getAll stays unbatched on /api/trpc', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(MODELS, MODELS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/model.getAll?');
    expect(sent[0].url).not.toContain('batch=1');
  });

  it('ON, signed out: model.getAll stays on /api/trpc (edge-cacheable path)', async () => {
    setFeedGoTransportModelGetAllEnabled(true);
    await callQuery(MODELS, MODELS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/model.getAll?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: an input too large for a GET stays on /api/trpc as POST', async () => {
    signIn();
    setFeedGoTransportModelGetAllEnabled(true);
    await callQuery(MODELS, {
      ...MODELS_INPUT,
      excludedTagIds: Array.from({ length: 800 }, (_, i) => i),
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('POST');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: the gallery feed is not moved (it has its own flag)', async () => {
    signIn();
    setFeedGoTransportModelGetAllEnabled(true);
    await callQuery(FEED, FEED_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/image.getImagesAsPostsInfinite?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('the gallery flag ON does not move model.getAll', async () => {
    signIn();
    setFeedGoTransportEnabled(true);
    await callQuery(MODELS, MODELS_INPUT);
    await callQuery(FEED, FEED_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/model.getAll?');
    expect(sent[1].url).toContain('/api/trpc-go/image.getImagesAsPostsInfinite?'); // positive control
  });
});

/**
 * `feedGoTransportInfinite`: the same transport for `image.getInfinite`, behind its OWN flag. Literal
 * paths, so a change to the shared constants cannot move these expectations with them.
 */
describe('feedGoTransportInfinite', () => {
  it('OFF (the default): image.getInfinite goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(IMAGES, IMAGES_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/image.getInfinite?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: image.getInfinite goes to /api/trpc-go/image.getInfinite as a GET', async () => {
    signIn();
    setFeedGoTransportInfiniteEnabled(true);
    await callQuery(IMAGES, IMAGES_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/image.getInfinite?');
    expect(sent[0].url).toContain('input=');
  });

  it('ON, signed in, in the batch cohort: still unbatched on the Go path', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    await callQuery(IMAGES, IMAGES_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc-go/image.getInfinite?');
    expect(sent[0].url).not.toContain('batch=1');
  });

  it('ON, signed out: image.getInfinite stays on /api/trpc (edge-cacheable path)', async () => {
    setFeedGoTransportInfiniteEnabled(true);
    await callQuery(IMAGES, IMAGES_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/image.getInfinite?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: an input too large for a GET stays on /api/trpc as POST', async () => {
    signIn();
    setFeedGoTransportInfiniteEnabled(true);
    await callQuery(IMAGES, {
      ...IMAGES_INPUT,
      excludedTagIds: Array.from({ length: 800 }, (_, i) => i),
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('POST');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: the gallery feed and model.getAll are not moved (each has its own flag)', async () => {
    signIn();
    setFeedGoTransportInfiniteEnabled(true);
    await callQuery(FEED, FEED_INPUT);
    await callQuery(MODELS, MODELS_INPUT);
    await callQuery(IMAGES, IMAGES_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/image.getImagesAsPostsInfinite?');
    expect(sent[1].url).toContain('/api/trpc/model.getAll?');
    expect(sent[2].url).toContain('/api/trpc-go/image.getInfinite?'); // positive control
  });

  it('the gallery and model.getAll flags ON do not move image.getInfinite', async () => {
    signIn();
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    await callQuery(IMAGES, IMAGES_INPUT);
    await callQuery(MODELS, MODELS_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/image.getInfinite?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
    expect(sent[1].url).toContain('/api/trpc-go/model.getAll?'); // positive control
  });
});

/**
 * `feedGoTransportHomeBlock`: the same transport for `homeBlock.getHomeBlock`, behind its OWN flag.
 * Literal paths.
 */
describe('feedGoTransportHomeBlock', () => {
  it('OFF (the default): homeBlock.getHomeBlock goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(HOME_BLOCK, HOME_BLOCK_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/homeBlock.getHomeBlock?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: homeBlock.getHomeBlock goes to /api/trpc-go/homeBlock.getHomeBlock as a GET', async () => {
    signIn();
    setFeedGoTransportHomeBlockEnabled(true);
    await callQuery(HOME_BLOCK, HOME_BLOCK_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/homeBlock.getHomeBlock?');
    expect(sent[0].url).toContain('input=');
    expect(sent[0].url).not.toContain('batch=1');
  });

  it('ON, signed in, in the batch cohort: still unbatched on the Go path', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    await callQuery(HOME_BLOCK, HOME_BLOCK_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc-go/homeBlock.getHomeBlock?');
    expect(sent[0].url).not.toContain('batch=1');
  });

  it('ON, signed out: homeBlock.getHomeBlock stays on /api/trpc (edge-cacheable path)', async () => {
    setFeedGoTransportHomeBlockEnabled(true);
    await callQuery(HOME_BLOCK, HOME_BLOCK_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/homeBlock.getHomeBlock?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: the three feed procedures are not moved, and their flags ON do not move it', async () => {
    signIn();
    setFeedGoTransportHomeBlockEnabled(true);
    await callQuery(MODELS, MODELS_INPUT);
    await callQuery(HOME_BLOCK, HOME_BLOCK_INPUT);
    setFeedGoTransportHomeBlockEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    await callQuery(HOME_BLOCK, HOME_BLOCK_INPUT);
    await callQuery(MODELS, MODELS_INPUT);

    expect(sent).toHaveLength(4);
    expect(sent[0].url).toContain('/api/trpc/model.getAll?');
    expect(sent[1].url).toContain('/api/trpc-go/homeBlock.getHomeBlock?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/homeBlock.getHomeBlock?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
    expect(sent[3].url).toContain('/api/trpc-go/model.getAll?'); // positive control
  });
});

/**
 * A browser rendered as signed out (`window.isAuthed === false`) always uses `/api/trpc`: no flag
 * moves its feed queries, and neither do the signed-in flags. Literal paths.
 */
describe('a signed-out browser', () => {
  const signOut = () => {
    (globalThis as { window?: unknown }).window = { isAuthed: false };
  };

  it('the signed-in flags ON do not move a signed-out browser', async () => {
    signOut();
    allTransport(true);
    await callQuery(FEED, FEED_INPUT);
    await callQuery(MODELS, MODELS_INPUT);
    await callQuery(IMAGES, IMAGES_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/image.getImagesAsPostsInfinite?');
    expect(sent[1].url).toContain('/api/trpc/model.getAll?');
    expect(sent[2].url).toContain('/api/trpc/image.getInfinite?');
    for (const s of sent) {
      expect(s.method).toBe('GET');
      expect(s.url).not.toContain('/api/trpc-go');
    }
  });

  it('the signed-in flags ON, session not known yet (window.isAuthed unset): stays on /api/trpc', async () => {
    (globalThis as { window?: unknown }).window = {};
    allTransport(true);
    await callQuery(IMAGES, IMAGES_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/image.getInfinite?');
  });
});

/**
 * `feedGoTransportRemixCards`: the same transport for `placement.getRemixGalleryCardSummaries`, behind
 * its OWN flag. Unlike the feed procedures it is batched while its flag is off. Literal paths.
 */
describe('feedGoTransportRemixCards', () => {
  it('OFF (the default): the card summaries go to /api/trpc as before', async () => {
    signIn();
    await callQuery(REMIX_CARDS, REMIX_CARDS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/placement.getRemixGalleryCardSummaries?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('OFF, in the batch cohort: batched on /api/trpc as before', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(REMIX_CARDS, REMIX_CARDS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/placement.getRemixGalleryCardSummaries?');
    expect(sent[0].url).toContain('batch=1');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: they go to /api/trpc-go/placement.getRemixGalleryCardSummaries as a GET', async () => {
    signIn();
    setFeedGoTransportRemixCardsEnabled(true);
    await callQuery(REMIX_CARDS, REMIX_CARDS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/placement.getRemixGalleryCardSummaries?');
    expect(sent[0].url).toContain('input=');
  });

  it('ON, signed in, in the batch cohort: unbatched on the Go path', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    await callQuery(REMIX_CARDS, REMIX_CARDS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc-go/placement.getRemixGalleryCardSummaries?');
    expect(sent[0].url).not.toContain('batch=1');
  });

  it('ON, signed out: they stay on /api/trpc (edge-cacheable path)', async () => {
    setFeedGoTransportRemixCardsEnabled(true);
    await callQuery(REMIX_CARDS, REMIX_CARDS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/placement.getRemixGalleryCardSummaries?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: the feed procedures are not moved, and their flags do not move the card summaries', async () => {
    signIn();
    setFeedGoTransportRemixCardsEnabled(true);
    await callQuery(IMAGES, IMAGES_INPUT);
    await callQuery(REMIX_CARDS, REMIX_CARDS_INPUT);
    setFeedGoTransportRemixCardsEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    await callQuery(REMIX_CARDS, REMIX_CARDS_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/image.getInfinite?');
    expect(sent[1].url).toContain('/api/trpc-go/placement.getRemixGalleryCardSummaries?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/placement.getRemixGalleryCardSummaries?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportResourceSelect`: the same transport for `model.getResourceSelect`, behind its OWN
 * flag. Its callers pass skipBatch, so it is unbatched with the flag on or off. Literal paths.
 */
describe('feedGoTransportResourceSelect', () => {
  it('OFF (the default): the picker goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(RESOURCE_SELECT, RESOURCE_SELECT_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/model.getResourceSelect?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/model.getResourceSelect as a GET', async () => {
    signIn();
    setFeedGoTransportResourceSelectEnabled(true);
    await callQuery(RESOURCE_SELECT, RESOURCE_SELECT_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/model.getResourceSelect?');
    expect(sent[0].url).toContain('input=');
  });

  it('ON, signed in, in the batch cohort: unbatched on the Go path', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    await callQuery(RESOURCE_SELECT, RESOURCE_SELECT_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc-go/model.getResourceSelect?');
    expect(sent[0].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportResourceSelectEnabled(true);
    await callQuery(RESOURCE_SELECT, RESOURCE_SELECT_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/model.getResourceSelect?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the picker', async () => {
    signIn();
    setFeedGoTransportResourceSelectEnabled(true);
    await callQuery(MODELS, MODELS_INPUT);
    await callQuery(RESOURCE_SELECT, RESOURCE_SELECT_INPUT);
    setFeedGoTransportResourceSelectEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    await callQuery(RESOURCE_SELECT, RESOURCE_SELECT_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getAll?');
    expect(sent[1].url).toContain('/api/trpc-go/model.getResourceSelect?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/model.getResourceSelect?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportCommentSection`: the same transport for `commentv3.getSection`, behind its OWN flag.
 * Its callers do not skip batching, so in the batch cohort it batches while the flag is off and goes
 * unbatched on the Go path while it is on. Literal paths.
 */
describe('feedGoTransportCommentSection', () => {
  it('OFF (the default): the section goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(COMMENT_SECTION, COMMENT_SECTION_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/commentv3.getSection?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/commentv3.getSection as a GET', async () => {
    signIn();
    setFeedGoTransportCommentSectionEnabled(true);
    await callQuery(COMMENT_SECTION, COMMENT_SECTION_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/commentv3.getSection?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(COMMENT_SECTION, COMMENT_SECTION_INPUT);
    setFeedGoTransportCommentSectionEnabled(true);
    await callQuery(COMMENT_SECTION, COMMENT_SECTION_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/commentv3.getSection?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/commentv3.getSection?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportCommentSectionEnabled(true);
    await callQuery(COMMENT_SECTION, COMMENT_SECTION_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/commentv3.getSection?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the section', async () => {
    signIn();
    setFeedGoTransportCommentSectionEnabled(true);
    await callQuery(MODELS, MODELS_INPUT);
    await callQuery(COMMENT_SECTION, COMMENT_SECTION_INPUT);
    setFeedGoTransportCommentSectionEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    await callQuery(COMMENT_SECTION, COMMENT_SECTION_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getAll?');
    expect(sent[1].url).toContain('/api/trpc-go/commentv3.getSection?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/commentv3.getSection?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportRemixVisibility`: the same transport for `placement.getRemixGalleryVisibility`,
 * behind its OWN flag. Its callers do not skip batching, so in the batch cohort it batches while the
 * flag is off and goes unbatched on the Go path while it is on. Literal paths.
 */
describe('feedGoTransportRemixVisibility', () => {
  it('OFF (the default): the visibility goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/placement.getRemixGalleryVisibility?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/placement.getRemixGalleryVisibility as a GET', async () => {
    signIn();
    setFeedGoTransportRemixVisibilityEnabled(true);
    await callQuery(REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/placement.getRemixGalleryVisibility?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT);
    setFeedGoTransportRemixVisibilityEnabled(true);
    await callQuery(REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/placement.getRemixGalleryVisibility?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/placement.getRemixGalleryVisibility?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportRemixVisibilityEnabled(true);
    await callQuery(REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/placement.getRemixGalleryVisibility?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the visibility', async () => {
    signIn();
    setFeedGoTransportRemixVisibilityEnabled(true);
    await callQuery(REMIX_CARDS, REMIX_CARDS_INPUT);
    await callQuery(REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT);
    setFeedGoTransportRemixVisibilityEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    await callQuery(REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/placement.getRemixGalleryCardSummaries?');
    expect(sent[1].url).toContain('/api/trpc-go/placement.getRemixGalleryVisibility?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/placement.getRemixGalleryVisibility?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportUserCreator`: the same transport for `user.getCreator`, behind its OWN flag. The
 * creator card is edge-cacheable (CACHEABLE_PROCEDURES), so it is never batched, flag on or off.
 * Literal paths.
 */
describe('feedGoTransportUserCreator', () => {
  it('OFF (the default): the card goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(USER_CREATOR, USER_CREATOR_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/user.getCreator?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/user.getCreator as a GET', async () => {
    signIn();
    setFeedGoTransportUserCreatorEnabled(true);
    await callQuery(USER_CREATOR, USER_CREATOR_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/user.getCreator?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: unbatched whether the flag is OFF or ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(USER_CREATOR, USER_CREATOR_INPUT);
    setFeedGoTransportUserCreatorEnabled(true);
    await callQuery(USER_CREATOR, USER_CREATOR_INPUT);
    await callQuery(ORDINARY, ORDINARY_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/user.getCreator?');
    expect(sent[0].url).not.toContain('batch=1');
    expect(sent[1].url).toContain('/api/trpc-go/user.getCreator?');
    expect(sent[1].url).not.toContain('batch=1');
    expect(sent[2].url).toContain('batch=1'); // positive control: the cohort does batch
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportUserCreatorEnabled(true);
    await callQuery(USER_CREATOR, USER_CREATOR_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/user.getCreator?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the card', async () => {
    signIn();
    setFeedGoTransportUserCreatorEnabled(true);
    await callQuery(COMMENT_SECTION, COMMENT_SECTION_INPUT);
    await callQuery(USER_CREATOR, USER_CREATOR_INPUT);
    setFeedGoTransportUserCreatorEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    setFeedGoTransportRemixVisibilityEnabled(true);
    await callQuery(USER_CREATOR, USER_CREATOR_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/commentv3.getSection?');
    expect(sent[1].url).toContain('/api/trpc-go/user.getCreator?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/user.getCreator?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportActiveSales`: the same transport for `model.getActiveSales` (the model cards' sale
 * badges), behind its OWN flag. Its callers batch it in the cohort while the flag is off; on the Go
 * path it is a single unbatched GET. Literal paths.
 */
describe('feedGoTransportActiveSales', () => {
  it('OFF (the default): the badges go to /api/trpc as before', async () => {
    signIn();
    await callQuery(ACTIVE_SALES, ACTIVE_SALES_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/model.getActiveSales?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/model.getActiveSales as a GET', async () => {
    signIn();
    setFeedGoTransportActiveSalesEnabled(true);
    await callQuery(ACTIVE_SALES, ACTIVE_SALES_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/model.getActiveSales?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(ACTIVE_SALES, ACTIVE_SALES_INPUT);
    setFeedGoTransportActiveSalesEnabled(true);
    await callQuery(ACTIVE_SALES, ACTIVE_SALES_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/model.getActiveSales?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/model.getActiveSales?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportActiveSalesEnabled(true);
    await callQuery(ACTIVE_SALES, ACTIVE_SALES_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/model.getActiveSales?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the badges', async () => {
    signIn();
    setFeedGoTransportActiveSalesEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(ACTIVE_SALES, ACTIVE_SALES_INPUT);
    setFeedGoTransportActiveSalesEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    setFeedGoTransportRemixVisibilityEnabled(true);
    setFeedGoTransportUserCreatorEnabled(true);
    setFeedGoTransportStorylinePostsEnabled(true);
    setFeedGoTransportStickerPlacementsEnabled(true);
    setFeedGoTransportVotableTagsEnabled(true);
    setFeedGoTransportCheckNotificationsEnabled(true);
    setFeedGoTransportEngagedModelsEnabled(true);
    setFeedGoTransportDonationGoalEnabled(true);
    setFeedGoTransportGenerationDataEnabled(true);
    await callQuery(ACTIVE_SALES, ACTIVE_SALES_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getById?');
    expect(sent[1].url).toContain('/api/trpc-go/model.getActiveSales?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/model.getActiveSales?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportDonationGoal`: the same transport for `modelVersion.donationGoal` (the model page's
 * donation goal), behind its OWN flag. Its caller batches it in the cohort while the flag is off; on the
 * Go path it is a single unbatched GET. Literal paths.
 */
describe('feedGoTransportDonationGoal', () => {
  it('OFF (the default): the goal goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(DONATION_GOAL, DONATION_GOAL_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/modelVersion.donationGoal?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/modelVersion.donationGoal as a GET', async () => {
    signIn();
    setFeedGoTransportDonationGoalEnabled(true);
    await callQuery(DONATION_GOAL, DONATION_GOAL_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/modelVersion.donationGoal?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(DONATION_GOAL, DONATION_GOAL_INPUT);
    setFeedGoTransportDonationGoalEnabled(true);
    await callQuery(DONATION_GOAL, DONATION_GOAL_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/modelVersion.donationGoal?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/modelVersion.donationGoal?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportDonationGoalEnabled(true);
    await callQuery(DONATION_GOAL, DONATION_GOAL_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/modelVersion.donationGoal?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the goal', async () => {
    signIn();
    setFeedGoTransportDonationGoalEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(DONATION_GOAL, DONATION_GOAL_INPUT);
    setFeedGoTransportDonationGoalEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    setFeedGoTransportRemixVisibilityEnabled(true);
    setFeedGoTransportUserCreatorEnabled(true);
    setFeedGoTransportActiveSalesEnabled(true);
    setFeedGoTransportStorylinePostsEnabled(true);
    await callQuery(DONATION_GOAL, DONATION_GOAL_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getById?');
    expect(sent[1].url).toContain('/api/trpc-go/modelVersion.donationGoal?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/modelVersion.donationGoal?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportGenerationData`: the same transport for `image.getGenerationData` (an image's
 * generation data), behind its OWN flag. It is in NEVER_BATCH_PROCEDURES, so it is never batched, flag
 * on or off. Literal paths. Isolation is checked against every other Go-transport procedure and flag,
 * both ways.
 */
describe('feedGoTransportGenerationData', () => {
  // Every other Go-transport procedure with its input (none for user.checkNotifications), so the
  // isolation cases cover each.
  const OTHERS: [string, Record<string, unknown> | undefined][] = [
    [FEED, FEED_INPUT],
    [MODELS, MODELS_INPUT],
    [IMAGES, IMAGES_INPUT],
    [HOME_BLOCK, HOME_BLOCK_INPUT],
    [REMIX_CARDS, REMIX_CARDS_INPUT],
    [RESOURCE_SELECT, RESOURCE_SELECT_INPUT],
    [COMMENT_SECTION, COMMENT_SECTION_INPUT],
    [REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT],
    [USER_CREATOR, USER_CREATOR_INPUT],
    [ACTIVE_SALES, ACTIVE_SALES_INPUT],
    [DONATION_GOAL, DONATION_GOAL_INPUT],
    [STORYLINE_POSTS, STORYLINE_POSTS_INPUT],
    [STICKERS, STICKERS_INPUT],
    [VOTABLE_TAGS, VOTABLE_TAGS_INPUT],
    [ENGAGED_MODELS, ENGAGED_MODELS_INPUT],
    [PLACEMENT_SPACE, PLACEMENT_SPACE_INPUT],
    [CHECK_NOTIFICATIONS, undefined],
    [LIVE_NOW, undefined],
    [SITE_STATUS, undefined],
    [BUG_LATEST, undefined],
    [CHAT_UNREAD, undefined],
    [DISMISSED, undefined],
    [FREE_STANDING, FREE_STANDING_INPUT],
    [SEARCH_HYDRATION, SEARCH_HYDRATION_INPUT],
    [ENTITY_COLLABORATORS, ENTITY_COLLABORATORS_INPUT],
    [AUCTIONS, undefined],
    [FOLLOWED_ANNOUNCEMENTS, FOLLOWED_ANNOUNCEMENTS_INPUT],
    [CONTEST_DETAILS, CONTEST_DETAILS_INPUT],
    [ASSOCIATED, ASSOCIATED_INPUT],
  ];

  it('the isolation cases name every other Go-transport procedure', () => {
    expect(OTHERS.map(([p]) => p).sort()).toEqual(
      [...GO_TRANSPORT_PROCEDURES].filter((p) => p !== GENERATION_DATA).sort()
    );
  });

  it('OFF (the default): the generation data goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(GENERATION_DATA, GENERATION_DATA_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/image.getGenerationData?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/image.getGenerationData as a GET', async () => {
    signIn();
    setFeedGoTransportGenerationDataEnabled(true);
    await callQuery(GENERATION_DATA, GENERATION_DATA_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/image.getGenerationData?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: unbatched whether the flag is OFF or ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(GENERATION_DATA, GENERATION_DATA_INPUT);
    setFeedGoTransportGenerationDataEnabled(true);
    await callQuery(GENERATION_DATA, GENERATION_DATA_INPUT);
    await callQuery(ORDINARY, ORDINARY_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/image.getGenerationData?');
    expect(sent[0].url).not.toContain('batch=1');
    expect(sent[1].url).toContain('/api/trpc-go/image.getGenerationData?');
    expect(sent[1].url).not.toContain('batch=1');
    expect(sent[2].url).toContain('batch=1'); // positive control: the cohort does batch
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportGenerationDataEnabled(true);
    await callQuery(GENERATION_DATA, GENERATION_DATA_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/image.getGenerationData?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: no other Go-transport procedure is moved', async () => {
    signIn();
    setFeedGoTransportGenerationDataEnabled(true);
    await callQuery(GENERATION_DATA, GENERATION_DATA_INPUT);
    for (const [path, input] of OTHERS) await callQuery(path, input);

    expect(sent).toHaveLength(1 + OTHERS.length);
    expect(sent[0].url).toContain('/api/trpc-go/image.getGenerationData?'); // positive control
    OTHERS.forEach(([path], i) => {
      expect(sent[i + 1].url, path).toContain(`/api/trpc/${path}?`);
      expect(sent[i + 1].url, path).not.toContain('/api/trpc-go');
    });
  });

  it('every other flag ON does not move it', async () => {
    signIn();
    allTransport(true);
    setFeedGoTransportGenerationDataEnabled(false);
    for (const [path, input] of OTHERS) await callQuery(path, input);
    await callQuery(GENERATION_DATA, GENERATION_DATA_INPUT);

    expect(sent).toHaveLength(OTHERS.length + 1);
    // Positive control: each other flag is on, so its own procedure went to the Go path.
    OTHERS.forEach(([path], i) => expect(sent[i].url, path).toContain(`/api/trpc-go/${path}?`));
    expect(sent[OTHERS.length].url).toContain('/api/trpc/image.getGenerationData?');
    expect(sent[OTHERS.length].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportStorylinePosts`: the same transport for `storyline.getForPosts` (the storyline pill
 * on post cards), behind its OWN flag. Its callers batch it in the cohort while the flag is off; on
 * the Go path it is a single unbatched GET. Literal paths.
 */
describe('feedGoTransportStorylinePosts', () => {
  it('OFF (the default): the pills go to /api/trpc as before', async () => {
    signIn();
    await callQuery(STORYLINE_POSTS, STORYLINE_POSTS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/storyline.getForPosts?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/storyline.getForPosts as a GET', async () => {
    signIn();
    setFeedGoTransportStorylinePostsEnabled(true);
    await callQuery(STORYLINE_POSTS, STORYLINE_POSTS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/storyline.getForPosts?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(STORYLINE_POSTS, STORYLINE_POSTS_INPUT);
    setFeedGoTransportStorylinePostsEnabled(true);
    await callQuery(STORYLINE_POSTS, STORYLINE_POSTS_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/storyline.getForPosts?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/storyline.getForPosts?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportStorylinePostsEnabled(true);
    await callQuery(STORYLINE_POSTS, STORYLINE_POSTS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/storyline.getForPosts?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the pills', async () => {
    signIn();
    setFeedGoTransportStorylinePostsEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(STORYLINE_POSTS, STORYLINE_POSTS_INPUT);
    setFeedGoTransportStorylinePostsEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    setFeedGoTransportRemixVisibilityEnabled(true);
    setFeedGoTransportUserCreatorEnabled(true);
    setFeedGoTransportActiveSalesEnabled(true);
    setFeedGoTransportStickerPlacementsEnabled(true);
    setFeedGoTransportVotableTagsEnabled(true);
    setFeedGoTransportCheckNotificationsEnabled(true);
    setFeedGoTransportEngagedModelsEnabled(true);
    setFeedGoTransportDonationGoalEnabled(true);
    setFeedGoTransportGenerationDataEnabled(true);
    await callQuery(STORYLINE_POSTS, STORYLINE_POSTS_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getById?');
    expect(sent[1].url).toContain('/api/trpc-go/storyline.getForPosts?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/storyline.getForPosts?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportStickerPlacements`: the same transport for `placement.getStickerPlacementsAndCounts`
 * (the sticker overlays and counts on image cards), behind its OWN flag. Its callers batch it in the
 * cohort while the flag is off; on the Go path it is a single unbatched GET. Literal paths.
 */
describe('feedGoTransportStickerPlacements', () => {
  it('OFF (the default): the overlays go to /api/trpc as before', async () => {
    signIn();
    await callQuery(STICKERS, STICKERS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/placement.getStickerPlacementsAndCounts?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/placement.getStickerPlacementsAndCounts as a GET', async () => {
    signIn();
    setFeedGoTransportStickerPlacementsEnabled(true);
    await callQuery(STICKERS, STICKERS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/placement.getStickerPlacementsAndCounts?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(STICKERS, STICKERS_INPUT);
    setFeedGoTransportStickerPlacementsEnabled(true);
    await callQuery(STICKERS, STICKERS_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/placement.getStickerPlacementsAndCounts?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/placement.getStickerPlacementsAndCounts?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportStickerPlacementsEnabled(true);
    await callQuery(STICKERS, STICKERS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/placement.getStickerPlacementsAndCounts?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the overlays', async () => {
    signIn();
    setFeedGoTransportStickerPlacementsEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(STICKERS, STICKERS_INPUT);
    setFeedGoTransportStickerPlacementsEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    setFeedGoTransportRemixVisibilityEnabled(true);
    setFeedGoTransportUserCreatorEnabled(true);
    setFeedGoTransportActiveSalesEnabled(true);
    setFeedGoTransportStorylinePostsEnabled(true);
    setFeedGoTransportVotableTagsEnabled(true);
    setFeedGoTransportCheckNotificationsEnabled(true);
    await callQuery(STICKERS, STICKERS_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getById?');
    expect(sent[1].url).toContain('/api/trpc-go/placement.getStickerPlacementsAndCounts?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/placement.getStickerPlacementsAndCounts?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportVotableTags`: the same transport for `tag.getVotableTags` (an image's tags), behind
 * its OWN flag. Its callers batch it in the cohort while the flag is off; on the Go path it is a single
 * unbatched GET. Literal paths.
 */
describe('feedGoTransportVotableTags', () => {
  it('OFF (the default): the tags go to /api/trpc as before', async () => {
    signIn();
    await callQuery(VOTABLE_TAGS, VOTABLE_TAGS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/tag.getVotableTags?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/tag.getVotableTags as a GET', async () => {
    signIn();
    setFeedGoTransportVotableTagsEnabled(true);
    await callQuery(VOTABLE_TAGS, VOTABLE_TAGS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/tag.getVotableTags?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(VOTABLE_TAGS, VOTABLE_TAGS_INPUT);
    setFeedGoTransportVotableTagsEnabled(true);
    await callQuery(VOTABLE_TAGS, VOTABLE_TAGS_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/tag.getVotableTags?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/tag.getVotableTags?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportVotableTagsEnabled(true);
    await callQuery(VOTABLE_TAGS, VOTABLE_TAGS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/tag.getVotableTags?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the tags', async () => {
    signIn();
    setFeedGoTransportVotableTagsEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(VOTABLE_TAGS, VOTABLE_TAGS_INPUT);
    setFeedGoTransportVotableTagsEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    setFeedGoTransportRemixVisibilityEnabled(true);
    setFeedGoTransportUserCreatorEnabled(true);
    setFeedGoTransportActiveSalesEnabled(true);
    setFeedGoTransportStorylinePostsEnabled(true);
    setFeedGoTransportStickerPlacementsEnabled(true);
    setFeedGoTransportCheckNotificationsEnabled(true);
    await callQuery(VOTABLE_TAGS, VOTABLE_TAGS_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getById?');
    expect(sent[1].url).toContain('/api/trpc-go/tag.getVotableTags?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/tag.getVotableTags?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/** The `input` query parameter a request carried, decoded (null when it carried none). */
const inputOf = (url: string) => {
  const raw = new URL(url, 'http://localhost').searchParams.get('input');
  return raw === null ? null : JSON.parse(raw);
};

/**
 * `feedGoTransportCheckNotifications`: the same transport for `user.checkNotifications` (the bell,
 * menu and placement badges), behind its OWN flag. The procedure takes no input; a signed-in browser
 * still sends `{ authed: true }` (authedCacheBypassLink), so the Go path is a GET carrying exactly
 * that. Its callers batch it in the cohort while the flag is off; on the Go path it is a single
 * unbatched GET. Literal paths.
 */
describe('feedGoTransportCheckNotifications', () => {
  it('OFF (the default): the counts go to /api/trpc as before', async () => {
    signIn();
    await callQuery(CHECK_NOTIFICATIONS);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/user.checkNotifications?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/user.checkNotifications as a GET with the authed input', async () => {
    signIn();
    setFeedGoTransportCheckNotificationsEnabled(true);
    await callQuery(CHECK_NOTIFICATIONS);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/user.checkNotifications?');
    expect(inputOf(sent[0].url)).toEqual({ json: { authed: true } });
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(CHECK_NOTIFICATIONS);
    setFeedGoTransportCheckNotificationsEnabled(true);
    await callQuery(CHECK_NOTIFICATIONS);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/user.checkNotifications?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/user.checkNotifications?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportCheckNotificationsEnabled(true);
    await callQuery(CHECK_NOTIFICATIONS);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/user.checkNotifications');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the counts', async () => {
    signIn();
    setFeedGoTransportCheckNotificationsEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(CHECK_NOTIFICATIONS);
    // Every other procedure's flag on, this one's off.
    allTransport(true);
    setFeedGoTransportCheckNotificationsEnabled(false);
    await callQuery(CHECK_NOTIFICATIONS);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getById?');
    expect(sent[1].url).toContain('/api/trpc-go/user.checkNotifications?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/user.checkNotifications?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportEngagedModels`: the same transport for `user.getEngagedModelsByIds` (the engaged-model
 * membership behind model cards), behind its OWN flag. Its callers batch it in the cohort while the flag
 * is off; on the Go path it is a single unbatched GET. Literal paths.
 */
describe('feedGoTransportEngagedModels', () => {
  it('OFF (the default): the membership goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(ENGAGED_MODELS, ENGAGED_MODELS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/user.getEngagedModelsByIds?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/user.getEngagedModelsByIds as a GET', async () => {
    signIn();
    setFeedGoTransportEngagedModelsEnabled(true);
    await callQuery(ENGAGED_MODELS, ENGAGED_MODELS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/user.getEngagedModelsByIds?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(ENGAGED_MODELS, ENGAGED_MODELS_INPUT);
    setFeedGoTransportEngagedModelsEnabled(true);
    await callQuery(ENGAGED_MODELS, ENGAGED_MODELS_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/user.getEngagedModelsByIds?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/user.getEngagedModelsByIds?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportEngagedModelsEnabled(true);
    await callQuery(ENGAGED_MODELS, ENGAGED_MODELS_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/user.getEngagedModelsByIds?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the membership', async () => {
    signIn();
    setFeedGoTransportEngagedModelsEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(ENGAGED_MODELS, ENGAGED_MODELS_INPUT);
    // Every other procedure's flag on, this one's off.
    allTransport(true);
    setFeedGoTransportEngagedModelsEnabled(false);
    await callQuery(ENGAGED_MODELS, ENGAGED_MODELS_INPUT);

    expect(sent).toHaveLength(3);
    expect(sent[0].url).toContain('/api/trpc/model.getById?');
    expect(sent[1].url).toContain('/api/trpc-go/user.getEngagedModelsByIds?'); // positive control
    expect(sent[2].url).toContain('/api/trpc/user.getEngagedModelsByIds?');
    expect(sent[2].url).not.toContain('/api/trpc-go');
  });

  it('its flag moves no other Go-transport procedure', async () => {
    signIn();
    setFeedGoTransportEngagedModelsEnabled(true);
    const others = [...GO_TRANSPORT_PROCEDURES].filter((p) => p !== ENGAGED_MODELS);
    // Positive control: there are others to check.
    expect(others.length).toBeGreaterThanOrEqual(11);
    for (const path of others) await callQuery(path, { a: 1 });

    expect(sent).toHaveLength(others.length);
    for (const s of sent) expect(s.url).not.toContain('/api/trpc-go');
  });
});

/**
 * `feedGoTransportPlacementSpace`: the same transport for `placement.getSpace` (an image's sticker
 * space), behind its OWN flag. Its caller batches it in the cohort while the flag is off; on the Go path
 * it is a single unbatched GET. Literal paths.
 */
describe('feedGoTransportPlacementSpace', () => {
  it('OFF (the default): the space goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(PLACEMENT_SPACE, PLACEMENT_SPACE_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc/placement.getSpace?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON, signed in: it goes to /api/trpc-go/placement.getSpace as a GET', async () => {
    signIn();
    setFeedGoTransportPlacementSpaceEnabled(true);
    await callQuery(PLACEMENT_SPACE, PLACEMENT_SPACE_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url).toContain('/api/trpc-go/placement.getSpace?');
    expect(sent[0].url).toContain('input=');
  });

  it('in the batch cohort: batched while OFF, unbatched on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(PLACEMENT_SPACE, PLACEMENT_SPACE_INPUT);
    setFeedGoTransportPlacementSpaceEnabled(true);
    await callQuery(PLACEMENT_SPACE, PLACEMENT_SPACE_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain('/api/trpc/placement.getSpace?');
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(sent[1].url).toContain('/api/trpc-go/placement.getSpace?');
    expect(sent[1].url).not.toContain('batch=1');
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportPlacementSpaceEnabled(true);
    await callQuery(PLACEMENT_SPACE, PLACEMENT_SPACE_INPUT);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('/api/trpc/placement.getSpace?');
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('ON: other procedures are not moved, and their flags do not move the space', async () => {
    signIn();
    setFeedGoTransportPlacementSpaceEnabled(true);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(REMIX_VISIBILITY, REMIX_VISIBILITY_INPUT);
    await callQuery(PLACEMENT_SPACE, PLACEMENT_SPACE_INPUT);
    setFeedGoTransportPlacementSpaceEnabled(false);
    setFeedGoTransportLiveNowEnabled(false);
    setFeedGoTransportSiteStatusEnabled(false);
    setFeedGoTransportBugLatestEnabled(false);
    setFeedGoTransportChatUnreadCountEnabled(false);
    setFeedGoTransportDismissedAnnouncementsEnabled(false);
    setFeedGoTransportFreeStandingEnabled(false);
    setFeedGoTransportSearchHydrationEnabled(false);
    setFeedGoTransportEntityCollaboratorsEnabled(false);
    setFeedGoTransportAuctionsEnabled(false);
    setFeedGoTransportFollowedAnnouncementsEnabled(false);
    setFeedGoTransportContestDetailsEnabled(false);
    setFeedGoTransportModelAssociatedEnabled(false);
    setFeedGoTransportEnabled(true);
    setFeedGoTransportModelGetAllEnabled(true);
    setFeedGoTransportInfiniteEnabled(true);
    setFeedGoTransportRemixCardsEnabled(true);
    setFeedGoTransportResourceSelectEnabled(true);
    setFeedGoTransportHomeBlockEnabled(true);
    setFeedGoTransportCommentSectionEnabled(true);
    setFeedGoTransportRemixVisibilityEnabled(true);
    setFeedGoTransportUserCreatorEnabled(true);
    setFeedGoTransportActiveSalesEnabled(true);
    await callQuery(PLACEMENT_SPACE, PLACEMENT_SPACE_INPUT);

    expect(sent).toHaveLength(4);
    expect(sent[0].url).toContain('/api/trpc/model.getById?');
    expect(sent[1].url).toContain('/api/trpc/placement.getRemixGalleryVisibility?');
    expect(sent[2].url).toContain('/api/trpc-go/placement.getSpace?'); // positive control
    expect(sent[3].url).toContain('/api/trpc/placement.getSpace?');
    expect(sent[3].url).not.toContain('/api/trpc-go');
  });
});

/**
 * The page chrome: `system.getLiveNow` (`feedGoTransportLiveNow`), `system.getSiteStatus`
 * (`feedGoTransportSiteStatus`) and `bug.getLatest` (`feedGoTransportBugLatest`), each behind its OWN
 * flag. Edge-cacheable, so never batched: on the Go path each is one unbatched GET of its literal path.
 */
describe('the page-chrome transport flags', () => {
  // Path only: the URL may carry an origin.
  const CHROME: [string, (on: boolean) => void][] = [
    [LIVE_NOW, setFeedGoTransportLiveNowEnabled],
    [SITE_STATUS, setFeedGoTransportSiteStatusEnabled],
    [BUG_LATEST, setFeedGoTransportBugLatestEnabled],
  ];

  it('OFF (the default): each goes to /api/trpc as before', async () => {
    signIn();
    for (const [p] of CHROME) await callQuery(p);
    expect(sent.map((x) => new URL(x.url, 'http://h').pathname)).toEqual(
      CHROME.map(([p]) => `/api/trpc/${p}`)
    );
  });

  for (const [proc, set] of CHROME) {
    it(`${proc} ON, signed in: only it goes to /api/trpc-go, one GET with the signed-in input, even in the batch cohort`, async () => {
      signIn();
      setTrpcBatchingEnabled(true);
      set(true);
      for (const [p] of CHROME) await callQuery(p);
      await callQuery(ORDINARY, ORDINARY_INPUT);
      const paths = sent.map((x) => new URL(x.url, 'http://h').pathname);
      expect(paths).toContain(`/api/trpc-go/${proc}`);
      for (const [p] of CHROME) if (p !== proc) expect(paths, p).toContain(`/api/trpc/${p}`);
      const go = sent.find((x) => new URL(x.url, 'http://h').pathname === `/api/trpc-go/${proc}`)!;
      expect(go.method).toBe('GET');
      expect(go.url).not.toContain('batch=1');
      // system.getLiveNow is in SHARED_EDGE_CACHE_PROCEDURES (the same answer for every viewer), so
      // a signed-in browser sends it unmarked; the other chrome procedures keep the marker.
      expect(inputOf(go.url)).toEqual(
        proc === LIVE_NOW ? { json: {} } : { json: { authed: true } }
      );
      // Nothing else reached the Go path.
      expect(sent.filter((x) => x.url.includes('/api/trpc-go'))).toHaveLength(1);
    });

    it(`${proc} ON, signed out: it stays on /api/trpc`, async () => {
      set(true);
      await callQuery(proc);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });

    it(`${proc}: every other Go-transport flag on does not move it`, async () => {
      signIn();
      allTransport(true);
      set(false);
      await callQuery(proc);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });
  }
});

/**
 * The signed-in page chrome: `chat.getUnreadCount` (`feedGoTransportChatUnreadCount`) and
 * `announcement.getDismissedAnnouncements` (`feedGoTransportDismissedAnnouncements`), each behind its OWN
 * flag. Neither takes an input the client sends (a signed-in browser's is `{ authed: true }`), and
 * neither is edge-cacheable: their callers batch them in the cohort while the flag is off; on the Go
 * path each is one unbatched GET of its literal path. Signed out, neither moves.
 */
describe('the signed-in chrome transport flags', () => {
  const VIEWER_CHROME: [string, (on: boolean) => void][] = [
    [CHAT_UNREAD, setFeedGoTransportChatUnreadCountEnabled],
    [DISMISSED, setFeedGoTransportDismissedAnnouncementsEnabled],
  ];

  it('OFF (the default): each goes to /api/trpc as before', async () => {
    signIn();
    for (const [p] of VIEWER_CHROME) await callQuery(p);
    expect(sent.map((x) => new URL(x.url, 'http://h').pathname)).toEqual(
      VIEWER_CHROME.map(([p]) => `/api/trpc/${p}`)
    );
  });

  for (const [proc, set] of VIEWER_CHROME) {
    it(`${proc} in the batch cohort: batched while OFF, one unbatched GET with the authed input on the Go path while ON`, async () => {
      signIn();
      setTrpcBatchingEnabled(true);
      await callQuery(proc);
      set(true);
      await callQuery(proc);

      expect(sent).toHaveLength(2);
      expect(sent[0].url).toContain(`/api/trpc/${proc}?`);
      expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
      expect(new URL(sent[1].url, 'http://h').pathname).toBe(`/api/trpc-go/${proc}`);
      expect(sent[1].method).toBe('GET');
      expect(sent[1].url).not.toContain('batch=1');
      expect(inputOf(sent[1].url)).toEqual({ json: { authed: true } });
    });

    it(`${proc} ON: only it moves; the other chrome read and an ordinary call stay on /api/trpc`, async () => {
      signIn();
      set(true);
      for (const [p] of VIEWER_CHROME) await callQuery(p);
      await callQuery(ORDINARY, ORDINARY_INPUT);
      const paths = sent.map((x) => new URL(x.url, 'http://h').pathname);
      expect(paths).toContain(`/api/trpc-go/${proc}`);
      for (const [p] of VIEWER_CHROME) if (p !== proc) expect(paths, p).toContain(`/api/trpc/${p}`);
      expect(sent.filter((x) => x.url.includes('/api/trpc-go'))).toHaveLength(1);
    });

    it(`${proc} ON, signed out: it stays on /api/trpc`, async () => {
      set(true);
      await callQuery(proc);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });

    it(`${proc}: every other Go-transport flag on does not move it`, async () => {
      signIn();
      allTransport(true);
      set(false);
      await callQuery(proc);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });
  }
});

/**
 * `placement.getFreeStanding` (`feedGoTransportFreeStanding`) and `user.getSearchHydration`
 * (`feedGoTransportSearchHydration`), each behind its OWN flag. Neither is edge-cacheable for a session:
 * their callers batch them in the cohort while the flag is off; on the Go path each is one unbatched GET
 * of its literal path carrying its input. Signed out, neither moves.
 */
describe('the free-standing and search-hydration transport flags', () => {
  const READS: [string, Record<string, unknown>, (on: boolean) => void][] = [
    [FREE_STANDING, FREE_STANDING_INPUT, setFeedGoTransportFreeStandingEnabled],
    [SEARCH_HYDRATION, SEARCH_HYDRATION_INPUT, setFeedGoTransportSearchHydrationEnabled],
  ];

  it('OFF (the default): each goes to /api/trpc as before', async () => {
    signIn();
    for (const [p, input] of READS) await callQuery(p, input);
    expect(sent.map((x) => new URL(x.url, 'http://h').pathname)).toEqual(
      READS.map(([p]) => `/api/trpc/${p}`)
    );
  });

  for (const [proc, input, set] of READS) {
    it(`${proc} in the batch cohort: batched while OFF, one unbatched GET with its input on the Go path while ON`, async () => {
      signIn();
      setTrpcBatchingEnabled(true);
      await callQuery(proc, input);
      set(true);
      await callQuery(proc, input);

      expect(sent).toHaveLength(2);
      expect(sent[0].url).toContain(`/api/trpc/${proc}?`);
      expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
      expect(new URL(sent[1].url, 'http://h').pathname).toBe(`/api/trpc-go/${proc}`);
      expect(sent[1].method).toBe('GET');
      expect(sent[1].url).not.toContain('batch=1');
      expect(inputOf(sent[1].url)).toEqual({ json: { ...input, authed: true } });
    });

    it(`${proc} ON: only it moves; the other read and an ordinary call stay on /api/trpc`, async () => {
      signIn();
      set(true);
      for (const [p, i] of READS) await callQuery(p, i);
      await callQuery(ORDINARY, ORDINARY_INPUT);
      const paths = sent.map((x) => new URL(x.url, 'http://h').pathname);
      expect(paths).toContain(`/api/trpc-go/${proc}`);
      for (const [p] of READS) if (p !== proc) expect(paths, p).toContain(`/api/trpc/${p}`);
      expect(sent.filter((x) => x.url.includes('/api/trpc-go'))).toHaveLength(1);
    });

    it(`${proc} ON, signed out: it stays on /api/trpc`, async () => {
      set(true);
      await callQuery(proc, input);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });

    it(`${proc}: every other Go-transport flag on does not move it`, async () => {
      signIn();
      allTransport(true);
      set(false);
      await callQuery(proc, input);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });
  }
});

/**
 * `entityCollaborator.get` (`feedGoTransportEntityCollaborators`) and `auction.getAll`
 * (`feedGoTransportAuctions`), each behind its OWN flag. Neither is edge-cacheable for a session: their
 * callers batch them in the cohort while the flag is off; on the Go path each is one unbatched GET of
 * its literal path carrying its input (auction.getAll's only `authed`). Signed out, neither moves.
 */
describe('the entity-collaborators and auctions transport flags', () => {
  const READS: [string, Record<string, unknown> | undefined, (on: boolean) => void][] = [
    [
      ENTITY_COLLABORATORS,
      ENTITY_COLLABORATORS_INPUT,
      setFeedGoTransportEntityCollaboratorsEnabled,
    ],
    [AUCTIONS, undefined, setFeedGoTransportAuctionsEnabled],
  ];

  it('OFF (the default): each goes to /api/trpc as before', async () => {
    signIn();
    for (const [p, input] of READS) await callQuery(p, input);
    expect(sent.map((x) => new URL(x.url, 'http://h').pathname)).toEqual(
      READS.map(([p]) => `/api/trpc/${p}`)
    );
  });

  for (const [proc, input, set] of READS) {
    it(`${proc} in the batch cohort: batched while OFF, one unbatched GET with its input on the Go path while ON`, async () => {
      signIn();
      setTrpcBatchingEnabled(true);
      await callQuery(proc, input);
      set(true);
      await callQuery(proc, input);

      expect(sent).toHaveLength(2);
      expect(sent[0].url).toContain(`/api/trpc/${proc}?`);
      expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
      expect(new URL(sent[1].url, 'http://h').pathname).toBe(`/api/trpc-go/${proc}`);
      expect(sent[1].method).toBe('GET');
      expect(sent[1].url).not.toContain('batch=1');
      expect(inputOf(sent[1].url)).toEqual({ json: { ...input, authed: true } });
    });

    it(`${proc} ON: only it moves; the other read and an ordinary call stay on /api/trpc`, async () => {
      signIn();
      set(true);
      for (const [p, i] of READS) await callQuery(p, i);
      await callQuery(ORDINARY, ORDINARY_INPUT);
      const paths = sent.map((x) => new URL(x.url, 'http://h').pathname);
      expect(paths).toContain(`/api/trpc-go/${proc}`);
      for (const [p] of READS) if (p !== proc) expect(paths, p).toContain(`/api/trpc/${p}`);
      expect(sent.filter((x) => x.url.includes('/api/trpc-go'))).toHaveLength(1);
    });

    it(`${proc} ON, signed out: it stays on /api/trpc`, async () => {
      set(true);
      await callQuery(proc, input);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });

    it(`${proc}: every other Go-transport flag on does not move it`, async () => {
      signIn();
      allTransport(true);
      set(false);
      await callQuery(proc, input);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });
  }
});

/**
 * `announcement.getFollowedAnnouncements` (`feedGoTransportFollowedAnnouncements`) and
 * `image.getContestCollectionDetails` (`feedGoTransportContestDetails`), each behind its OWN flag. Neither
 * is edge-cacheable for a session: their callers batch them in the cohort while the flag is off; on the Go
 * path each is one unbatched GET of its literal path carrying its input. Signed out, neither moves.
 */
describe('the followed-announcements and contest-details transport flags', () => {
  const READS: [string, Record<string, unknown> | undefined, (on: boolean) => void][] = [
    [
      FOLLOWED_ANNOUNCEMENTS,
      FOLLOWED_ANNOUNCEMENTS_INPUT,
      setFeedGoTransportFollowedAnnouncementsEnabled,
    ],
    [CONTEST_DETAILS, CONTEST_DETAILS_INPUT, setFeedGoTransportContestDetailsEnabled],
  ];

  it('OFF (the default): each goes to /api/trpc as before', async () => {
    signIn();
    for (const [p, input] of READS) await callQuery(p, input);
    expect(sent.map((x) => new URL(x.url, 'http://h').pathname)).toEqual(
      READS.map(([p]) => `/api/trpc/${p}`)
    );
  });

  for (const [proc, input, set] of READS) {
    it(`${proc} in the batch cohort: batched while OFF, one unbatched GET with its input on the Go path while ON`, async () => {
      signIn();
      setTrpcBatchingEnabled(true);
      await callQuery(proc, input);
      set(true);
      await callQuery(proc, input);

      expect(sent).toHaveLength(2);
      expect(sent[0].url).toContain(`/api/trpc/${proc}?`);
      expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
      expect(new URL(sent[1].url, 'http://h').pathname).toBe(`/api/trpc-go/${proc}`);
      expect(sent[1].method).toBe('GET');
      expect(sent[1].url).not.toContain('batch=1');
      expect(inputOf(sent[1].url)).toEqual({ json: { ...input, authed: true } });
    });

    it(`${proc} ON: only it moves; the other read and an ordinary call stay on /api/trpc`, async () => {
      signIn();
      set(true);
      for (const [p, i] of READS) await callQuery(p, i);
      await callQuery(ORDINARY, ORDINARY_INPUT);
      const paths = sent.map((x) => new URL(x.url, 'http://h').pathname);
      expect(paths).toContain(`/api/trpc-go/${proc}`);
      for (const [p] of READS) if (p !== proc) expect(paths, p).toContain(`/api/trpc/${p}`);
      expect(sent.filter((x) => x.url.includes('/api/trpc-go'))).toHaveLength(1);
    });

    it(`${proc} ON, signed out: it stays on /api/trpc`, async () => {
      set(true);
      await callQuery(proc, input);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });

    it(`${proc}: every other Go-transport flag on does not move it`, async () => {
      signIn();
      allTransport(true);
      set(false);
      await callQuery(proc, input);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain(`/api/trpc/${proc}`);
      expect(sent[0].url).not.toContain('/api/trpc-go');
    });
  }
});

/**
 * `model.getAssociatedResourcesCardData` (`feedGoTransportModelAssociated`), a model page's Suggested
 * Resources, behind its OWN flag. Not edge-cacheable, so its caller batches it in the cohort while the
 * flag is off; on the Go path it is one unbatched GET of its literal path carrying the caller's input
 * and the signed-in `authed` key. Signed out, it never moves (the transport is signed-in only).
 */
describe('feedGoTransportModelAssociated', () => {
  it('OFF (the default): it goes to /api/trpc as before', async () => {
    signIn();
    await callQuery(ASSOCIATED, ASSOCIATED_INPUT);
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0].url, 'http://h').pathname).toBe(`/api/trpc/${ASSOCIATED}`);
  });

  it('in the batch cohort: batched while OFF, one unbatched GET with its input on the Go path while ON', async () => {
    signIn();
    setTrpcBatchingEnabled(true);
    await callQuery(ASSOCIATED, ASSOCIATED_INPUT);
    setFeedGoTransportModelAssociatedEnabled(true);
    await callQuery(ASSOCIATED, ASSOCIATED_INPUT);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toContain(`/api/trpc/${ASSOCIATED}?`);
    expect(sent[0].url).toContain('batch=1'); // positive control: the cohort does batch it
    expect(new URL(sent[1].url, 'http://h').pathname).toBe(`/api/trpc-go/${ASSOCIATED}`);
    expect(sent[1].method).toBe('GET');
    expect(sent[1].url).not.toContain('batch=1');
    expect(inputOf(sent[1].url)).toEqual({ json: { ...ASSOCIATED_INPUT, authed: true } });
  });

  it('ON: only it moves; an ordinary call and the other Go-transport procedures stay on /api/trpc', async () => {
    signIn();
    setFeedGoTransportModelAssociatedEnabled(true);
    await callQuery(ASSOCIATED, ASSOCIATED_INPUT);
    await callQuery(ORDINARY, ORDINARY_INPUT);
    await callQuery(MODELS, MODELS_INPUT);
    await callQuery(CHAT_UNREAD);
    const paths = sent.map((x) => new URL(x.url, 'http://h').pathname);
    expect(paths).toEqual([
      `/api/trpc-go/${ASSOCIATED}`,
      `/api/trpc/${ORDINARY}`,
      `/api/trpc/${MODELS}`,
      `/api/trpc/${CHAT_UNREAD}`,
    ]);
  });

  it('ON, signed out: it stays on /api/trpc', async () => {
    setFeedGoTransportModelAssociatedEnabled(true);
    await callQuery(ASSOCIATED, ASSOCIATED_INPUT);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain(`/api/trpc/${ASSOCIATED}`);
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });

  it('every other Go-transport flag on does not move it', async () => {
    signIn();
    allTransport(true);
    setFeedGoTransportModelAssociatedEnabled(false);
    await callQuery(ASSOCIATED, ASSOCIATED_INPUT);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain(`/api/trpc/${ASSOCIATED}`);
    expect(sent[0].url).not.toContain('/api/trpc-go');
  });
});
