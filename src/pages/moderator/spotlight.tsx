import { Container } from '@mantine/core';
import { Page } from '~/components/AppLayout/Page';
import { Meta } from '~/components/Meta/Meta';
import { SpotlightEditor } from '~/components/Moderation/Spotlight/SpotlightEditor';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

export const getServerSideProps = createServerSideProps({
  requireModerator: true,
  useSession: true,
  resolver: async ({ session }) => {
    if (!session || !session.user?.isModerator)
      return { redirect: { destination: '/', permanent: false } };
    return { props: {} };
  },
});

function SpotlightPage() {
  return (
    <>
      <Meta title="Landing spotlight" deIndex />
      <Container size="md" py="lg">
        <SpotlightEditor />
      </Container>
    </>
  );
}

export default Page(SpotlightPage);
