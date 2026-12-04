import { Stack } from '@mantine/core';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { useFeedSearchQuery } from '~/components/Filters/FeedSearchInput';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { ToolsInfinite } from '~/components/Tool/ToolsInfinite';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { ToolFeedFilters } from '~/components/Filters/FeedFilters/ToolFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';

export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ features }) => {
    if (!features?.toolSearch)
      return {
        redirect: { destination: '/', permanent: false },
      };

    return { props: {} };
  },
});

function ToolsPage() {
  const features = useFeatureFlags();
  const searchText = useFeedSearchQuery();
  const query = features.pageSearch ? searchText : undefined;

  return (
    <>
      <Meta
        title="Civitai Tools | AI Tools Showcase"
        description="Discover the latest tools used to create generative AI art and explore a gallery of AI-generated art"
        canonical="/tools"
      />
      <MasonryContainer>
        <Stack gap="xs">
          <ToolsInfinite filters={{ query }} />
        </Stack>
      </MasonryContainer>
    </>
  );
}

export default Page(ToolsPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
  subNav: <SubNav2 filters={<ToolFeedFilters ml="auto" />} />,
});
