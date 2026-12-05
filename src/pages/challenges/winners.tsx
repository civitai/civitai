import { Stack, Title, Group, ThemeIcon, Text } from '@mantine/core';
import { IconTrophy } from '@tabler/icons-react';
import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { CompletedChallengesInfinite } from '~/components/Challenge/Infinite/CompletedChallengesInfinite';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { ChallengeSource } from '~/shared/utils/prisma/enums';

export const getServerSideProps = createServerSideProps({
  resolver: async ({ features }) => {
    if (!features?.challengePlatform) return { notFound: true };
    return { props: {} };
  },
});

function PreviousWinnersPage() {
  return (
    <>
      <Meta
        title="Previous Challenge Winners | Civitai"
        description="Browse past AI art challenge winners and their prize-winning creations"
        canonical="/challenges/winners"
      />

      <MasonryContainer>
        <Stack gap="md">
          {/* Header */}
          <Group gap="sm">
            <ThemeIcon size="xl" radius="xl" color="yellow" variant="light">
              <IconTrophy size={24} />
            </ThemeIcon>
            <div>
              <Title order={1}>Daily Challenge Winners</Title>
              <Text c="dimmed" size="sm">
                Browse completed daily challenges and their winners
              </Text>
            </div>
          </Group>

          <CompletedChallengesInfinite filters={{ source: [ChallengeSource.System] }} />
        </Stack>
      </MasonryContainer>
    </>
  );
}

export default Page(PreviousWinnersPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
});
