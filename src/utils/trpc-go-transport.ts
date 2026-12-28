/**
 * State for the Go-transport flags (`feedGoTransport`, `feedGoTransportModelGetAll`,
 * `feedGoTransportInfinite`, `feedGoTransportHomeBlock`, `feedGoTransportRemixCards`,
 * `feedGoTransportResourceSelect`, `feedGoTransportCommentSection`, `feedGoTransportRemixVisibility`,
 * `feedGoTransportUserCreator`, `feedGoTransportActiveSales`, `feedGoTransportStorylinePosts`,
 * `feedGoTransportStickerPlacements`, `feedGoTransportVotableTags`,
 * `feedGoTransportCheckNotifications`,
 * `feedGoTransportEngagedModels`, `feedGoTransportDonationGoal`,
 * `feedGoTransportPlacementSpace`, `feedGoTransportGenerationData`, and the page-chrome
 * `feedGoTransportLiveNow`, `feedGoTransportSiteStatus`, `feedGoTransportBugLatest`, and the
 * signed-in `feedGoTransportChatUnreadCount`, `feedGoTransportDismissedAnnouncements`,
 * `feedGoTransportFreeStanding`, `feedGoTransportSearchHydration`,
 * `feedGoTransportEntityCollaborators`, `feedGoTransportAuctions`,
 * `feedGoTransportFollowedAnnouncements`, `feedGoTransportContestDetails`, and
 * `feedGoTransportModelAssociated`),
 * kept out of
 * `~/utils/trpc` so the provider that writes them does not import the tRPC client module (component
 * tests mock that module with a fixed export list) — the same split as `~/utils/trpc-batch-window`.
 *
 * With a procedure's flag on, `shouldUseGoTransport` in `~/utils/trpc` sends that procedure to
 * `GO_TRANSPORT_URL` instead of `/api/trpc`, so an exact-path route can hand a per-user cohort to
 * a separate Go feed service.
 *
 * `feedGoTransportBatch` (its own flag, default OFF) batches those Go-transport calls with EACH
 * OTHER, never with a `/api/trpc` call: `/api/trpc-go/<p1>,<p2>?batch=1&input={"0":…,"1":…}`
 * (`shouldBatchGoTransport` in `~/utils/trpc`). Off, each one is its own request, as before.
 */

/**
 * Module-scoped toggles, one per procedure, written by `FeatureFlagsProvider` from each procedure's
 * own flag (default OFF). Mutable module state for the same reason as the batching toggle: the
 * terminating link is built once and re-reads them per operation.
 */
let feedGoTransportEnabled = false;
let feedGoTransportModelGetAllEnabled = false;
let feedGoTransportInfiniteEnabled = false;
let feedGoTransportHomeBlockEnabled = false;
let feedGoTransportRemixCardsEnabled = false;
let feedGoTransportResourceSelectEnabled = false;
let feedGoTransportCommentSectionEnabled = false;
let feedGoTransportRemixVisibilityEnabled = false;
let feedGoTransportUserCreatorEnabled = false;
let feedGoTransportActiveSalesEnabled = false;
let feedGoTransportDonationGoalEnabled = false;
let feedGoTransportGenerationDataEnabled = false;
let feedGoTransportLiveNowEnabled = false;
let feedGoTransportSiteStatusEnabled = false;
let feedGoTransportBugLatestEnabled = false;
let feedGoTransportChatUnreadCountEnabled = false;
let feedGoTransportDismissedAnnouncementsEnabled = false;
let feedGoTransportFreeStandingEnabled = false;
let feedGoTransportSearchHydrationEnabled = false;
let feedGoTransportEntityCollaboratorsEnabled = false;
let feedGoTransportAuctionsEnabled = false;
let feedGoTransportFollowedAnnouncementsEnabled = false;
let feedGoTransportContestDetailsEnabled = false;
let feedGoTransportModelAssociatedEnabled = false;
let feedGoTransportStorylinePostsEnabled = false;
let feedGoTransportStickerPlacementsEnabled = false;
let feedGoTransportVotableTagsEnabled = false;
let feedGoTransportCheckNotificationsEnabled = false;
let feedGoTransportEngagedModelsEnabled = false;
let feedGoTransportPlacementSpaceEnabled = false;
let feedGoTransportBatchEnabled = false;

/**
 * Procedure → whether its flag is on. Each procedure has its OWN flag, so one can be turned on (or
 * killed) without moving the other. An operation whose flag is on never joins a `/api/trpc` batch
 * (`shouldBatch` checks `isGoTransportEnabledFor`): a batched path names every procedure in it, and a
 * route in front of this app can send a batch to the Go service only when every procedure it names is
 * one of these. So the Go-transport calls batch only with each other, behind `feedGoTransportBatch`
 * (`shouldBatchGoTransport`), under the same rules as the `/api/trpc` batch: the feed procedures stay
 * unbatched (`NEVER_BATCH_PROCEDURES`, for their own reasons), and so do `homeBlock.getHomeBlock` and
 * `user.getCreator`, by being edge-cacheable (`CACHEABLE_PROCEDURES`). Each procedure has its own exact
 * rewrite in `next.config.mjs`, and a comma list of only these procedures has one more. Tests pin all
 * of it.
 */
const GO_TRANSPORT_FLAGS: Readonly<Record<string, () => boolean>> = {
  'image.getImagesAsPostsInfinite': () => feedGoTransportEnabled,
  'model.getAll': () => feedGoTransportModelGetAllEnabled,
  'image.getInfinite': () => feedGoTransportInfiniteEnabled,
  'homeBlock.getHomeBlock': () => feedGoTransportHomeBlockEnabled,
  'placement.getRemixGalleryCardSummaries': () => feedGoTransportRemixCardsEnabled,
  'model.getResourceSelect': () => feedGoTransportResourceSelectEnabled,
  'commentv3.getSection': () => feedGoTransportCommentSectionEnabled,
  'placement.getRemixGalleryVisibility': () => feedGoTransportRemixVisibilityEnabled,
  'user.getCreator': () => feedGoTransportUserCreatorEnabled,
  'model.getActiveSales': () => feedGoTransportActiveSalesEnabled,
  'modelVersion.donationGoal': () => feedGoTransportDonationGoalEnabled,
  'image.getGenerationData': () => feedGoTransportGenerationDataEnabled,
  'system.getLiveNow': () => feedGoTransportLiveNowEnabled,
  'system.getSiteStatus': () => feedGoTransportSiteStatusEnabled,
  'bug.getLatest': () => feedGoTransportBugLatestEnabled,
  'chat.getUnreadCount': () => feedGoTransportChatUnreadCountEnabled,
  'announcement.getDismissedAnnouncements': () => feedGoTransportDismissedAnnouncementsEnabled,
  'placement.getFreeStanding': () => feedGoTransportFreeStandingEnabled,
  'user.getSearchHydration': () => feedGoTransportSearchHydrationEnabled,
  'entityCollaborator.get': () => feedGoTransportEntityCollaboratorsEnabled,
  'auction.getAll': () => feedGoTransportAuctionsEnabled,
  'announcement.getFollowedAnnouncements': () => feedGoTransportFollowedAnnouncementsEnabled,
  'image.getContestCollectionDetails': () => feedGoTransportContestDetailsEnabled,
  'model.getAssociatedResourcesCardData': () => feedGoTransportModelAssociatedEnabled,
  'storyline.getForPosts': () => feedGoTransportStorylinePostsEnabled,
  'placement.getStickerPlacementsAndCounts': () => feedGoTransportStickerPlacementsEnabled,
  'tag.getVotableTags': () => feedGoTransportVotableTagsEnabled,
  'user.checkNotifications': () => feedGoTransportCheckNotificationsEnabled,
  'user.getEngagedModelsByIds': () => feedGoTransportEngagedModelsEnabled,
  'placement.getSpace': () => feedGoTransportPlacementSpaceEnabled,
};

/** Procedures a Go-transport flag can move (whichever flag is on). */
export const GO_TRANSPORT_PROCEDURES: ReadonlySet<string> = new Set(
  Object.keys(GO_TRANSPORT_FLAGS)
);

/** Whether `path`'s own Go-transport flag is on (false for any other procedure). */
export function isGoTransportEnabledFor(path: string): boolean {
  return Object.prototype.hasOwnProperty.call(GO_TRANSPORT_FLAGS, path)
    ? GO_TRANSPORT_FLAGS[path]()
    : false;
}

/**
 * `feedGoTransportBatch`: whether this browser batches its Go-transport calls with each other
 * (`shouldBatchGoTransport` in `~/utils/trpc`). Off (the default), each is its own request.
 */
export function isGoTransportBatchEnabled(): boolean {
  return feedGoTransportBatchEnabled;
}

/** `feedGoTransportBatch`: batch the Go-transport calls with each other. */
export function setFeedGoTransportBatchEnabled(enabled: boolean) {
  feedGoTransportBatchEnabled = enabled;
}

/**
 * The separate path. `next.config.mjs` rewrites `<this>/<procedure>` back to `/api/trpc/<procedure>`
 * for each procedure above (only those), and `<this>/<p1>,<p2>,…` back to `/api/trpc/<p1>,<p2>,…` when
 * every name in the list is one of them, so with no route in front of it the request still reaches
 * this app and is served: a flag can never strand a request. Edge caching applies here as on
 * `/api/trpc/`, as a separate cache entry from the same query there (measured:
 * apps/feed-go/DESIGN.md, "Edge caching of").
 */
export const GO_TRANSPORT_URL = '/api/trpc-go';

/** `feedGoTransport`: `image.getImagesAsPostsInfinite`. */
export function setFeedGoTransportEnabled(enabled: boolean) {
  feedGoTransportEnabled = enabled;
}

/** `feedGoTransportModelGetAll`: `model.getAll`. */
export function setFeedGoTransportModelGetAllEnabled(enabled: boolean) {
  feedGoTransportModelGetAllEnabled = enabled;
}

/** `feedGoTransportInfinite`: `image.getInfinite`. */
export function setFeedGoTransportInfiniteEnabled(enabled: boolean) {
  feedGoTransportInfiniteEnabled = enabled;
}

/** `feedGoTransportHomeBlock`: `homeBlock.getHomeBlock`. */
export function setFeedGoTransportHomeBlockEnabled(enabled: boolean) {
  feedGoTransportHomeBlockEnabled = enabled;
}

/** `feedGoTransportRemixCards`: `placement.getRemixGalleryCardSummaries`. */
export function setFeedGoTransportRemixCardsEnabled(enabled: boolean) {
  feedGoTransportRemixCardsEnabled = enabled;
}

/** `feedGoTransportResourceSelect`: `model.getResourceSelect`. */
export function setFeedGoTransportResourceSelectEnabled(enabled: boolean) {
  feedGoTransportResourceSelectEnabled = enabled;
}

/** `feedGoTransportCommentSection`: `commentv3.getSection`. */
export function setFeedGoTransportCommentSectionEnabled(enabled: boolean) {
  feedGoTransportCommentSectionEnabled = enabled;
}

/** `feedGoTransportRemixVisibility`: `placement.getRemixGalleryVisibility`. */
export function setFeedGoTransportRemixVisibilityEnabled(enabled: boolean) {
  feedGoTransportRemixVisibilityEnabled = enabled;
}

/** `feedGoTransportUserCreator`: `user.getCreator`. */
export function setFeedGoTransportUserCreatorEnabled(enabled: boolean) {
  feedGoTransportUserCreatorEnabled = enabled;
}

/** `feedGoTransportActiveSales`: `model.getActiveSales`. */
export function setFeedGoTransportActiveSalesEnabled(enabled: boolean) {
  feedGoTransportActiveSalesEnabled = enabled;
}

/** `feedGoTransportDonationGoal`: `modelVersion.donationGoal`. */
export function setFeedGoTransportDonationGoalEnabled(enabled: boolean) {
  feedGoTransportDonationGoalEnabled = enabled;
}

/** `feedGoTransportGenerationData`: `image.getGenerationData`. */
export function setFeedGoTransportGenerationDataEnabled(enabled: boolean) {
  feedGoTransportGenerationDataEnabled = enabled;
}

/** `feedGoTransportLiveNow`: `system.getLiveNow` (page chrome). */
export function setFeedGoTransportLiveNowEnabled(enabled: boolean) {
  feedGoTransportLiveNowEnabled = enabled;
}

/** `feedGoTransportSiteStatus`: `system.getSiteStatus` (page chrome). */
export function setFeedGoTransportSiteStatusEnabled(enabled: boolean) {
  feedGoTransportSiteStatusEnabled = enabled;
}

/** `feedGoTransportBugLatest`: `bug.getLatest` (page chrome). */
export function setFeedGoTransportBugLatestEnabled(enabled: boolean) {
  feedGoTransportBugLatestEnabled = enabled;
}

/** `feedGoTransportChatUnreadCount`: `chat.getUnreadCount` (the header chat badge, signed in). */
export function setFeedGoTransportChatUnreadCountEnabled(enabled: boolean) {
  feedGoTransportChatUnreadCountEnabled = enabled;
}

/**
 * `feedGoTransportDismissedAnnouncements`: `announcement.getDismissedAnnouncements` (the account-level
 * announcement dismissals, signed in).
 */
export function setFeedGoTransportDismissedAnnouncementsEnabled(enabled: boolean) {
  feedGoTransportDismissedAnnouncementsEnabled = enabled;
}

/** `feedGoTransportFreeStanding`: `placement.getFreeStanding` (the free-placement allowance). */
export function setFeedGoTransportFreeStandingEnabled(enabled: boolean) {
  feedGoTransportFreeStandingEnabled = enabled;
}

/** `feedGoTransportSearchHydration`: `user.getSearchHydration` (the search pages' avatars). */
export function setFeedGoTransportSearchHydrationEnabled(enabled: boolean) {
  feedGoTransportSearchHydrationEnabled = enabled;
}

/** `feedGoTransportEntityCollaborators`: `entityCollaborator.get` (a post's collaborators). */
export function setFeedGoTransportEntityCollaboratorsEnabled(enabled: boolean) {
  feedGoTransportEntityCollaboratorsEnabled = enabled;
}

/** `feedGoTransportAuctions`: `auction.getAll` (the active auctions). */
export function setFeedGoTransportAuctionsEnabled(enabled: boolean) {
  feedGoTransportAuctionsEnabled = enabled;
}

/** `feedGoTransportFollowedAnnouncements`: `announcement.getFollowedAnnouncements` (the bell's feed). */
export function setFeedGoTransportFollowedAnnouncementsEnabled(enabled: boolean) {
  feedGoTransportFollowedAnnouncementsEnabled = enabled;
}

/** `feedGoTransportContestDetails`: `image.getContestCollectionDetails` (an image's contest entries). */
export function setFeedGoTransportContestDetailsEnabled(enabled: boolean) {
  feedGoTransportContestDetailsEnabled = enabled;
}

/**
 * `feedGoTransportModelAssociated`: `model.getAssociatedResourcesCardData` (a model page's Suggested
 * Resources, signed in).
 */
export function setFeedGoTransportModelAssociatedEnabled(enabled: boolean) {
  feedGoTransportModelAssociatedEnabled = enabled;
}

/** `feedGoTransportStorylinePosts`: `storyline.getForPosts`. */
export function setFeedGoTransportStorylinePostsEnabled(enabled: boolean) {
  feedGoTransportStorylinePostsEnabled = enabled;
}

/** `feedGoTransportStickerPlacements`: `placement.getStickerPlacementsAndCounts`. */
export function setFeedGoTransportStickerPlacementsEnabled(enabled: boolean) {
  feedGoTransportStickerPlacementsEnabled = enabled;
}

/** `feedGoTransportVotableTags`: `tag.getVotableTags`. */
export function setFeedGoTransportVotableTagsEnabled(enabled: boolean) {
  feedGoTransportVotableTagsEnabled = enabled;
}

/** `feedGoTransportCheckNotifications`: `user.checkNotifications`. */
export function setFeedGoTransportCheckNotificationsEnabled(enabled: boolean) {
  feedGoTransportCheckNotificationsEnabled = enabled;
}

/** `feedGoTransportEngagedModels`: `user.getEngagedModelsByIds`. */
export function setFeedGoTransportEngagedModelsEnabled(enabled: boolean) {
  feedGoTransportEngagedModelsEnabled = enabled;
}

/** `feedGoTransportPlacementSpace`: `placement.getSpace`. */
export function setFeedGoTransportPlacementSpaceEnabled(enabled: boolean) {
  feedGoTransportPlacementSpaceEnabled = enabled;
}
