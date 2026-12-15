import { Title } from '@mantine/core';
import { IconLayoutGrid } from '@tabler/icons-react';
import { useCallback, useState } from 'react';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { CategoryTags } from '~/components/CategoryTags/CategoryTags';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { ModelsInfinite } from '~/components/Model/Infinite/ModelsInfinite';
import { LandingHeading } from '~/components/Model/Landing/LandingShelf';
import { ModelsLanding } from '~/components/Model/Landing/ModelsLanding';
import { useShowModelsLanding } from '~/components/Model/Landing/useShowModelsLanding';
import type { ModelsLandingSeed } from '~/components/Model/Landing/models-landing-seed';
import { planModelsLandingSeed } from '~/components/Model/Landing/models-landing-seed';
import {
  useModelBrowseFilters,
  useModelBrowseUrlSync,
  useModelQueryParams,
} from '~/components/Model/model.utils';
import type { PeriodMode } from '~/server/schema/base.schema';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { ModelFeedFilters } from '~/components/Filters/FeedFilters/ModelFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';
import { FeedControlsAnchor } from '~/components/Landing/FeedControlsDock';
import {
  PreferredBaseModelsNotice,
  usePreferredBaseModels,
} from '~/components/PreferredBaseModels/PreferredBaseModels';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { getServerBrowsingLevel } from '~/server/utils/browsing-level';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { isMobileUserAgent } from '~/shared/utils/mobile-user-agent';

type ModelsPageProps = { landingSeed?: ModelsLandingSeed };

/**
 * `modelsLandingSeed` (docs/features/models-landing.md, Server seed): a bare /models load prefetches
 * Featured and Hot with the inputs the landing asks for, plus the hidden preferences the shelves
 * filter by, so both render in the HTML. Off, or for any other request, nothing is prefetched.
 */
export const getServerSideProps = createServerSideProps<ModelsPageProps>({
  useSSG: true,
  resolver: async ({ ctx, ssg, session, features }) => {
    const plan = ssg
      ? planModelsLandingSeed({
          features,
          query: ctx.query,
          browsingLevel: () =>
            getServerBrowsingLevel({
              canViewNsfw: features?.canViewNsfw ?? false,
              user: session?.user,
            }),
        })
      : null;
    if (!ssg || !plan) return { props: {} };

    await Promise.all([
      ssg.model.getLanding.prefetch(plan.landing),
      ssg.landingSpotlight.getCards.prefetch(plan.spotlight),
      prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
    ]);
    const landingSeed: ModelsLandingSeed = {
      compact: isMobileUserAgent(ctx.req.headers['user-agent']),
    };
    return { props: { landingSeed } };
  },
});

function ModelsPage({ landingSeed }: ModelsPageProps) {
  const { set, view: queryView, ...queryParams } = useModelQueryParams();
  const { feedOverrides, filters: browseFilters } = useModelBrowseFilters();
  const { username, query } = queryParams;
  const features = useFeatureFlags();
  // The keyword search ignores the period; the semantic search filters by it.
  const periodMode = query && !features.modelFeedSearch ? ('stats' as PeriodMode) : undefined;
  const queryFilters = { ...queryParams, ...feedOverrides };

  if (periodMode) queryFilters.periodMode = periodMode;

  const preferred = usePreferredBaseModels();
  const { favorites, archived, collectionId } = queryParams;
  const preferredApplies =
    !!preferred &&
    !browseFilters.baseModels?.length &&
    !(username || browseFilters.hidden || favorites || archived || collectionId);
  if (preferredApplies) queryFilters.baseModels = preferred.baseModels;

  useModelBrowseUrlSync();

  const showLanding = useShowModelsLanding();
  const [feedLoaded, setFeedLoaded] = useState(false);
  const onFirstPageLoaded = useCallback(() => setFeedLoaded(true), []);

  return (
    <>
      <Meta
        title="AI Image & Video Models, LoRAs & Checkpoints | Civitai"
        description="Download AI image and video models from the largest community library: checkpoints and LoRAs for Illustrious, Pony, SDXL, Flux, Wan and more."
        canonical="/models"
      />

      <MasonryContainer className="flex flex-col gap-2">
        {username && typeof username === 'string' && <Title>Models by {username}</Title>}
        {showLanding && <ModelsLanding feedLoaded={feedLoaded} seed={landingSeed} />}
        <div
          className={showLanding ? 'mt-11 flex flex-col gap-4 max-sm:mt-8 max-sm:gap-3' : undefined}
        >
          {showLanding && (
            <LandingHeading
              icon={<IconLayoutGrid size={22} stroke={2} className="max-sm:size-[18px]" />}
              title="All models"
              action={
                <FeedControlsAnchor className="ml-auto max-sm:ml-0 max-sm:basis-full">
                  {/* No `filtersWrapper`: its phone rule stretches each button across the row. */}
                  <ModelFeedFilters className="" />
                </FeedControlsAnchor>
              }
            />
          )}
          <div className="flex flex-col gap-2">
            <CategoryTags />
            {preferredApplies && (
              <PreferredBaseModelsNotice labels={preferred.labels} noun="models" />
            )}
            <ModelsInfinite
              firstRowPriority
              filters={queryFilters}
              showEof
              showAds
              searchable
              onFirstPageLoaded={showLanding ? onFirstPageLoaded : undefined}
            />
          </div>
        </div>
      </MasonryContainer>
    </>
  );
}

export default Page(ModelsPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
  subNav: <ModelsSubNav />,
});

function ModelsSubNav() {
  const showLanding = useShowModelsLanding();
  return <SubNav2 filters={<ModelFeedFilters ml="auto" />} dockFilters={showLanding} />;
}
