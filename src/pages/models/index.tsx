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
import { useHiddenLandingSections } from '~/components/Model/Landing/useHiddenLandingSections';
import {
  useModelBrowseFilters,
  useModelBrowseUrlSync,
  useModelQueryParams,
} from '~/components/Model/model.utils';
import type { PeriodMode } from '~/server/schema/base.schema';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { ModelFeedFilters } from '~/components/Filters/FeedFilters/ModelFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';

function ModelsPage() {
  const { set, view: queryView, ...queryParams } = useModelQueryParams();
  const { feedOverrides } = useModelBrowseFilters();
  const { username, query } = queryParams;
  const features = useFeatureFlags();
  // The keyword search ignores the period; the semantic search filters by it.
  const periodMode = query && !features.modelFeedSearch ? ('stats' as PeriodMode) : undefined;
  const queryFilters = { ...queryParams, ...feedOverrides };

  if (periodMode) queryFilters.periodMode = periodMode;

  useModelBrowseUrlSync();

  const { allHidden } = useHiddenLandingSections();
  const showLanding =
    !!features.modelsLanding && !allHidden && !username && !(features.modelFeedSearch && query);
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
        {/* @ai: open product decision: feed controls stay in SubNav2 until decided. */}
        {showLanding && <ModelsLanding feedLoaded={feedLoaded} />}
        <div
          className={showLanding ? 'mt-11 flex flex-col gap-4 max-sm:mt-8 max-sm:gap-3' : undefined}
        >
          {showLanding && (
            <LandingHeading
              icon={<IconLayoutGrid size={22} stroke={2} className="max-sm:size-[18px]" />}
              title="All models"
            />
          )}
          <div className="flex flex-col gap-2">
            <CategoryTags />
            <ModelsInfinite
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
  subNav: <SubNav2 filters={<ModelFeedFilters ml="auto" />} />,
});
