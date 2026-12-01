import { SegmentedControl, Stack, Title } from '@mantine/core';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { BountiesInfinite } from '~/components/Bounty/Infinite/BountiesInfinite';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { constants } from '~/server/common/constants';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import styles from './index.module.css';
import type { BountyEngagementTypeQueryParam } from '~/components/Bounty/bounty.utils';
import { useBountyQueryParams } from '~/components/Bounty/bounty.utils';
import { BountyFeedFilters } from '~/components/Filters/FeedFilters/BountyFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';

export const getServerSideProps = createServerSideProps({
  resolver: async ({ features }) => {
    if (!features?.bounties) return { notFound: true };
  },
});

function BountiesPage() {
  const { query, replace } = useBountyQueryParams();

  const handleEngagementChange = (value: string) => {
    replace({ engagement: value as BountyEngagementTypeQueryParam });
  };

  return (
    <>
      <Meta
        title="Collaborate on Generative AI Art With Civitai Bounties"
        description="Post bounties and collaborate with generative AI creators, or make your mark in Civitai and earn Buzz by successfully completing them"
        canonical="/bounties"
      />

      <MasonryContainer>
        <Stack gap="xs">
          {query.engagement && (
            <Stack gap="xl" align="flex-start">
              <Title>Bounties</Title>
              <SegmentedControl
                classNames={styles}
                transitionDuration={0}
                radius="xl"
                mb="xl"
                data={[...constants.bounties.engagementTypes]}
                value={query.engagement}
                onChange={handleEngagementChange}
                withItemsBorders={false}
              />
            </Stack>
          )}
          {/* An engagement view lists the viewer's own bounties; the search covers the whole feed. */}
          <BountiesInfinite
            filters={query.engagement ? { ...query, status: undefined } : query}
            searchable={!query.engagement}
          />
        </Stack>
      </MasonryContainer>
    </>
  );
}

export default Page(BountiesPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
  subNav: <SubNav2 filters={<BountyFeedFilters ml="auto" />} />,
});
