import { Title } from '@mantine/core';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { CategoryTags } from '~/components/CategoryTags/CategoryTags';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { ModelsInfinite } from '~/components/Model/Infinite/ModelsInfinite';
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

  return (
    <>
      <Meta
        title="AI Image & Video Models, LoRAs & Checkpoints | Civitai"
        description="Download AI image and video models from the largest community library: checkpoints and LoRAs for Illustrious, Pony, SDXL, Flux, Wan and more."
        canonical="/models"
      />

      <MasonryContainer className="flex flex-col gap-2">
        {username && typeof username === 'string' && <Title>Models by {username}</Title>}
        <div className="flex flex-col gap-2">
          <CategoryTags />
          <ModelsInfinite filters={queryFilters} showEof showAds searchable />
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
