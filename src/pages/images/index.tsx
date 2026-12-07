import { Title } from '@mantine/core';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { ImageFeedTagBar } from '~/components/Image/Filters/ImageFeedTagBar';
import { useImageQueryParams } from '~/components/Image/image.utils';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { ImageFeedFilters } from '~/components/Filters/FeedFilters/ImageFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';

export default Page(
  function () {
    const { query } = useImageQueryParams();
    const { hidden } = query;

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
            <ImagesInfinite showEof showAds landscapeSpan searchable creatorAttribution />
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
