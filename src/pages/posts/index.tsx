import { Stack } from '@mantine/core';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { IsClient } from '~/components/IsClient/IsClient';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import PostsInfinite from '~/components/Post/Infinite/PostsInfinite';
import { usePostQueryParams } from '~/components/Post/post.utils';
import { ActiveTagFilter } from '~/components/Tags/ActiveTagFilter';
import { PostFeedFilters } from '~/components/Filters/FeedFilters/PostFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';

function PostsPage() {
  const { query } = usePostQueryParams();

  return (
    <>
      <Meta
        title="Community Posts | Civitai"
        description="Discover creative posts from our community featuring AI art created with Stable Diffusion, Flux, and other models. Find tutorials, showcases, and inspiration."
        canonical="/posts"
      />
      <MasonryContainer>
        <Stack gap="xs">
          <ActiveTagFilter tagIds={query.tags ?? []} />
          <IsClient>
            <PostsInfinite filters={query} showEof showAds firstRowPriority />
          </IsClient>
        </Stack>
      </MasonryContainer>
    </>
  );
}

export default Page(PostsPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
  subNav: <SubNav2 filters={<PostFeedFilters ml="auto" />} />,
});
