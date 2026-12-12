import { Title } from '@mantine/core';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { ImageFeedTagBar } from '~/components/Image/Filters/ImageFeedTagBar';
import { useImageFilters, useImageQueryParams } from '~/components/Image/image.utils';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { ImageFeedFilters } from '~/components/Filters/FeedFilters/ImageFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';
import {
  PreferredBaseModelsNotice,
  usePreferredBaseModels,
} from '~/components/PreferredBaseModels/PreferredBaseModels';

export default Page(
  function () {
    const { query } = useImageQueryParams();
    const { hidden } = query;
    const { baseModels } = useImageFilters('images');
    // A default, not a pick: only while the feed's own Base model filter is empty, and never on a scoped feed.
    const preferred = usePreferredBaseModels();
    const scoped = [
      hidden,
      query.modelId,
      query.modelVersionId,
      query.postId,
      query.userId,
      query.username,
      query.collectionId,
      query.hubId,
      query.remixOfId,
    ].some(Boolean);
    const preferredApplies = !!preferred && !scoped && !baseModels?.length;

    return (
      <>
        <Meta
          title="AI Art Gallery | Civitai"
          description="Explore millions of AI-generated images created with Stable Diffusion, Flux, and other models. Discover prompts, techniques, and inspiration."
          canonical="/images"
        />
        {/* <ToolBanner /> */}
        <MasonryContainer className="min-h-full">
          {/* <Announcements /> */}
          {hidden && <Title>Your Hidden Images</Title>}
          <div className="flex flex-col gap-2.5">
            <ImageFeedTagBar feed="images" />
            {preferredApplies && (
              <PreferredBaseModelsNotice labels={preferred.labels} noun="images" />
            )}
            <ImagesInfinite
              showEof
              showAds
              landscapeSpan
              searchable
              filters={preferredApplies ? { baseModels: preferred.baseModels } : undefined}
            />
          </div>
        </MasonryContainer>
      </>
    );
  },
  {
    InnerLayout: FeedLayout,
    announcements: <Announcements className="mb-3" />,
    subNav: <SubNav2 filters={<ImageFeedFilters ml="auto" hideMediaTypes />} />,
  }
);
