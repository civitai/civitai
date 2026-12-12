import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { SubNav2 } from '~/components/AppLayout/SubNav';
import { MusicFeedFilters } from '~/components/Music/MusicFeedFilters';
import { MusicFeedPage } from '~/components/Music/MusicFeedPage';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

export const getServerSideProps = createServerSideProps({
  resolver: async ({ features }) => {
    if (!features?.music) return { notFound: true };
    return { props: {} };
  },
});

export default Page(MusicFeedPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
  subNav: <SubNav2 filters={<MusicFeedFilters />} dockFilters />,
});
