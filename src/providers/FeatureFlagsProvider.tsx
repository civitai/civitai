import { useSession } from '~/providers/SessionProvider';
import { useEffect, useMemo, useState } from 'react';
import { type FeatureAccess } from '~/server/services/feature-flags.service';
import { setTrpcBatchingEnabled, trpc } from '~/utils/trpc';
import { setFeedEventsEnabled } from '~/utils/feed-events';
import { impressionTelemetryOn } from '~/components/TrackView/impressionBuffer';
import {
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
  setFeedGoTransportStorylinePostsEnabled,
  setFeedGoTransportStickerPlacementsEnabled,
  setFeedGoTransportVotableTagsEnabled,
  setFeedGoTransportCheckNotificationsEnabled,
  setFeedGoTransportEngagedModelsEnabled,
  setFeedGoTransportPlacementSpaceEnabled,
  setFeedGoTransportBatchEnabled,
} from '~/utils/trpc-go-transport';
import { setTrpcUnifiedBatchWindowEnabled } from '~/utils/trpc-batch-window';
import { setClientShadowCompareEnabled } from '~/utils/trpc-shadow-compare';
import { setSiteSearchProxyEnabled } from '~/components/Search/site-search-transport';
import { setSearchAvatarHydrationDeferred } from '~/components/Search/searchAvatarHydration';
import { setSemanticArticleSearchEnabled } from '~/components/Search/semanticArticleSearchFlag';
import { setSemanticComicSearchEnabled } from '~/components/Search/semanticComicSearchFlag';
import { OverlayFastPathContext } from '~/components/MantineOverlays/overlayFastPathContext';
import { setGenerationDataRequiresLogin } from '~/store/generation-data-login-flag';
import { FeatureFlagsCtx, FeatureFlagsReadyCtx } from '~/providers/FeatureFlagsContext';

export {
  FixedFeatureFlagsProvider,
  useFeatureFlags,
  useFeatureFlagsReady,
  useOptionalFeatureFlags,
} from '~/providers/FeatureFlagsContext';
import { retryUnlessPaused } from '~/utils/trpc-requests-paused';
export type { UseFeatureFlagsReturn } from '~/providers/FeatureFlagsContext';

/** The viewer's flags when they arrive after mount (a shell page's page data). */
export type FeatureFlagsSeed = { flags: FeatureAccess };

export const FeatureFlagsProvider = ({
  children,
  flags: initialFlags,
  userFlags,
  seed,
}: {
  children: React.ReactNode;
  flags: FeatureAccess;
  // SSR-computed per-user toggleable overlay. When present, seeds the
  // `user.getFeatureFlags` query so the client never fetches it on bootstrap.
  userFlags?: FeatureAccess;
  /** `null` while the viewer's flags are on their way (not ready), then they replace `flags` once. */
  seed?: FeatureFlagsSeed | null;
}) => {
  const session = useSession();
  const [frozenFlags] = useState(initialFlags);
  const flags = seed ? seed.flags : frozenFlags;

  const {
    data: userFeatures = {} as FeatureAccess,
    isSuccess,
    isError,
  } = trpc.user.getFeatureFlags.useQuery(undefined, {
    gcTime: Infinity,
    staleTime: Infinity,
    // A failed fetch here reads as an EMPTY overlay ({} merges over host flags),
    // and with staleTime: Infinity and this provider never remounting, nothing
    // ever refetches it — every toggleable-gated page 404s for the whole SPA
    // session on one transient failure. Retry a couple of times, and while the
    // query is errored re-enable the (globally disabled) focus refetch so a
    // later tab-in self-heals instead of staying wedged.
    retry: retryUnlessPaused(2),
    refetchOnWindowFocus: (query) => query.state.status === 'error',
    enabled: !!session.data,
    initialData: userFlags,
  });

  // Logged-out (query disabled) → ready immediately on the complete SSR flags.
  // Logged-in → ready once the per-user overlay is KNOWN, i.e. the query has
  // SETTLED (success or error) — matching #2464's original `isFetched` gate.
  //
  // Why `isSuccess || isError` instead of `isFetched`: with an SSR seed
  // (`initialData`) React Query marks the query `isSuccess: true` from frame 0
  // and never performs a network fetch (staleTime: Infinity), so `isFetched`
  // stays FALSE forever — which would wedge readiness false for every seeded
  // logged-in user and permanently hide the chat icon + 3 migration alerts.
  // `isSuccess` flips true immediately on the seed (no flash: user flags are
  // present from frame 0). The `|| isError` arm preserves the no-seed error
  // path: a client fetch that fails through its retries still settles to ready,
  // exactly as `isFetched` did, so consumers don't hang forever on an outage.
  const ready = seed !== null && (!session.data || isSuccess || isError);

  const featureFlags = useMemo(
    () => ({
      ...flags,
      ...userFeatures,
    }),
    [flags, userFeatures]
  );

  // Bridge `siteSearchProxy` and `searchDeferAvatarHydration` to the module-scope search clients,
  // and `feedGoTransport` / `feedGoTransportModelGetAll` / `feedGoTransportInfinite` /
  // `feedGoTransportHomeBlock` / `feedGoTransportRemixCards` / `feedGoTransportResourceSelect` /
  // `feedGoTransportCommentSection` / `feedGoTransportRemixVisibility` /
  // `feedGoTransportUserCreator` / `feedGoTransportActiveSales` / `feedGoTransportStorylinePosts` /
  // `feedGoTransportStickerPlacements` / `feedGoTransportVotableTags` /
  // `feedGoTransportCheckNotifications` / `feedGoTransportEngagedModels` /
  // `feedGoTransportDonationGoal` / `feedGoTransportPlacementSpace` / `feedGoTransportBatch` /
  // `feedGoTransportGenerationData` / `feedGoTransportLiveNow` / `feedGoTransportSiteStatus` /
  // `feedGoTransportBugLatest` / `feedGoTransportChatUnreadCount` /
  // `feedGoTransportDismissedAnnouncements` / `feedGoTransportFreeStanding` /
  // `feedGoTransportSearchHydration` / `feedGoTransportEntityCollaborators` /
  // `feedGoTransportAuctions` / `feedGoTransportFollowedAnnouncements` /
  // `feedGoTransportContestDetails` / `feedGoTransportModelAssociated` /
  // `clientShadowCompare` to the tRPC link. Written while
  // rendering, so the searches InstantSearch starts from the first commit's effects already go the
  // right way. Browser only: on the server this module flag would be shared across concurrent
  // requests.
  if (typeof window !== 'undefined') {
    setSiteSearchProxyEnabled(!!featureFlags.siteSearchProxy);
    setSearchAvatarHydrationDeferred(!!featureFlags.searchDeferAvatarHydration);
    setSemanticArticleSearchEnabled(!!featureFlags.semanticArticleSearch);
    setSemanticComicSearchEnabled(!!featureFlags.semanticComicSearch);
    setFeedGoTransportEnabled(!!featureFlags.feedGoTransport);
    setFeedGoTransportModelGetAllEnabled(!!featureFlags.feedGoTransportModelGetAll);
    setFeedGoTransportInfiniteEnabled(!!featureFlags.feedGoTransportInfinite);
    setFeedGoTransportHomeBlockEnabled(!!featureFlags.feedGoTransportHomeBlock);
    setFeedGoTransportRemixCardsEnabled(!!featureFlags.feedGoTransportRemixCards);
    setFeedGoTransportResourceSelectEnabled(!!featureFlags.feedGoTransportResourceSelect);
    setFeedGoTransportCommentSectionEnabled(!!featureFlags.feedGoTransportCommentSection);
    setFeedGoTransportRemixVisibilityEnabled(!!featureFlags.feedGoTransportRemixVisibility);
    setFeedGoTransportUserCreatorEnabled(!!featureFlags.feedGoTransportUserCreator);
    setFeedGoTransportActiveSalesEnabled(!!featureFlags.feedGoTransportActiveSales);
    setFeedGoTransportDonationGoalEnabled(!!featureFlags.feedGoTransportDonationGoal);
    setFeedGoTransportGenerationDataEnabled(!!featureFlags.feedGoTransportGenerationData);
    setFeedGoTransportLiveNowEnabled(!!featureFlags.feedGoTransportLiveNow);
    setFeedGoTransportSiteStatusEnabled(!!featureFlags.feedGoTransportSiteStatus);
    setFeedGoTransportBugLatestEnabled(!!featureFlags.feedGoTransportBugLatest);
    setFeedGoTransportChatUnreadCountEnabled(!!featureFlags.feedGoTransportChatUnreadCount);
    setFeedGoTransportDismissedAnnouncementsEnabled(
      !!featureFlags.feedGoTransportDismissedAnnouncements
    );
    setFeedGoTransportFreeStandingEnabled(!!featureFlags.feedGoTransportFreeStanding);
    setFeedGoTransportSearchHydrationEnabled(!!featureFlags.feedGoTransportSearchHydration);
    setFeedGoTransportEntityCollaboratorsEnabled(!!featureFlags.feedGoTransportEntityCollaborators);
    setFeedGoTransportAuctionsEnabled(!!featureFlags.feedGoTransportAuctions);
    setFeedGoTransportFollowedAnnouncementsEnabled(
      !!featureFlags.feedGoTransportFollowedAnnouncements
    );
    setFeedGoTransportContestDetailsEnabled(!!featureFlags.feedGoTransportContestDetails);
    setFeedGoTransportModelAssociatedEnabled(!!featureFlags.feedGoTransportModelAssociated);
    setFeedGoTransportStorylinePostsEnabled(!!featureFlags.feedGoTransportStorylinePosts);
    setFeedGoTransportStickerPlacementsEnabled(!!featureFlags.feedGoTransportStickerPlacements);
    setFeedGoTransportVotableTagsEnabled(!!featureFlags.feedGoTransportVotableTags);
    setFeedGoTransportCheckNotificationsEnabled(!!featureFlags.feedGoTransportCheckNotifications);
    setFeedGoTransportEngagedModelsEnabled(!!featureFlags.feedGoTransportEngagedModels);
    setFeedGoTransportPlacementSpaceEnabled(!!featureFlags.feedGoTransportPlacementSpace);
    setFeedGoTransportBatchEnabled(!!featureFlags.feedGoTransportBatch);
    setClientShadowCompareEnabled(!!featureFlags.clientShadowCompare);
    setFeedEventsEnabled(impressionTelemetryOn(featureFlags));
    setGenerationDataRequiresLogin(!!featureFlags.generationDataRequiresLogin);
  }

  // Bridge `trpcBatching` to the module-scope tRPC link (see `shouldBatch` in
  // `~/utils/trpc`).
  //
  // With `trpcBatchingFirstCommit` on, it is written while rendering: child
  // effects run before parent effects and React Query starts a query's fetch
  // from an effect, so the effect below alone would miss the first commit's
  // queries. Browser only — on the server this module flag would be shared
  // across concurrent requests.
  if (typeof window !== 'undefined' && featureFlags.trpcBatchingFirstCommit) {
    setTrpcBatchingEnabled(!!featureFlags.trpcBatching);
    setTrpcUnifiedBatchWindowEnabled(!!featureFlags.trpcUnifiedBatchWindow);
  }
  // With `trpcBatchingFirstCommit` off, this effect is the only writer, so
  // batching applies only to queries sent after the provider has mounted. With
  // it on, this writes the value the render already wrote.
  useEffect(() => {
    setTrpcBatchingEnabled(!!featureFlags.trpcBatching);
  }, [featureFlags.trpcBatching]);
  // Same two writers for the shared batch window (see `~/utils/trpc-batch-window`).
  useEffect(() => {
    setTrpcUnifiedBatchWindowEnabled(!!featureFlags.trpcUnifiedBatchWindow);
  }, [featureFlags.trpcUnifiedBatchWindow]);

  return (
    <FeatureFlagsCtx.Provider value={featureFlags}>
      <FeatureFlagsReadyCtx.Provider value={ready}>
        <OverlayFastPathContext.Provider value={featureFlags.ssrClosedOverlayFastPath === true}>
          {children}
        </OverlayFastPathContext.Provider>
      </FeatureFlagsReadyCtx.Provider>
    </FeatureFlagsCtx.Provider>
  );
};
