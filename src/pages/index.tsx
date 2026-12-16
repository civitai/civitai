import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { TREE_FARM_ACCESS_INPUT } from '~/components/Events/TreeFarm/tree-farm.types';
import { Home as PersonalizedHomepage } from '~/pages/home';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

export const getServerSideProps = createServerSideProps({
  useSession: true,
  useSSG: true,
  resolver: async ({ ssg }) => {
    if (ssg)
      await Promise.all([
        ssg.homeBlock.getHomeBlocks.prefetch({}),
        // The Tree Farm's home block renders only once the viewer's access is known, so without
        // this its banner (often the page's largest paint) is missing from the server render.
        // The answer is per viewer, and this render asks as its own. The input is the hook's own
        // object, so the prefetched answer lands under the key the hook reads.
        ssg.event.getAccess.prefetch(TREE_FARM_ACCESS_INPUT),
      ]);

    return { props: {} };
  },
});

function Home() {
  return <PersonalizedHomepage />;
}

export default Page(Home, {
  announcements: <Announcements className="mb-3" />,
  InnerLayout: FeedLayout,
  browsingLevel: publicBrowsingLevelsFlag,
});
