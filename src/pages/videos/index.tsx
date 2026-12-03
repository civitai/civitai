import { Stack, Title } from '@mantine/core';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { ImageFeedTagBar } from '~/components/Image/Filters/ImageFeedTagBar';
import { useImageFilters } from '~/components/Image/image.utils';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import { IsClient } from '~/components/IsClient/IsClient';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { videoFeedSearchOn } from '~/components/Search/search-target';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { VideoFeedFilters } from '~/components/Filters/FeedFilters/VideoFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';

function VideosPage() {
  const { hidden, ...filters } = useImageFilters('videos');
  const features = useFeatureFlags();

  return (
    <>
      <Meta
        title="Civitai Video Gallery | AI-Generated Art Showcase"
        description="See the latest art created by the generative AI art community and delve into the inspirations and prompts behind their work"
        canonical="/videos"
      />
      <MasonryContainer>
        {hidden && <Title>Your Hidden Videos</Title>}
        <Stack gap="xs">
          <ImageFeedTagBar feed="videos" />
          <IsClient>
            <ImagesInfinite
              filterType="videos"
              filters={{ ...filters, types: ['video'] }}
              showEof
              showAds
              searchable={videoFeedSearchOn(features)}
            />
          </IsClient>
        </Stack>
      </MasonryContainer>
    </>
  );
}

export default Page(VideosPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
  subNav: <SubNav2 filters={<VideoFeedFilters ml="auto" />} />,
});
