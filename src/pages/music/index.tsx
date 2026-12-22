import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { SubNav2 } from '~/components/AppLayout/SubNav';
import { MusicFeedFilters } from '~/components/Music/MusicFeedFilters';
import { MusicFeedPage } from '~/components/Music/MusicFeedPage';

export default Page(MusicFeedPage, {
  InnerLayout: FeedLayout,
  announcements: <Announcements className="mb-3" />,
  subNav: <SubNav2 filters={<MusicFeedFilters />} dockFilters />,
});
