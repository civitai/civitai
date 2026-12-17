import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { newHomeBlockShuffleSeed } from '~/components/HomeBlocks/homeBlockShuffle';
import { Home as PersonalizedHomepage } from '~/pages/home';
import { prefetchHomePageForSsr } from '~/server/utils/home-page-ssr';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

type HomePageProps = {
  /** Set when the server render prefetched the first block of cards (`homeFirstBlockSsr`). */
  homeShuffleSeed?: number;
};

export const getServerSideProps = createServerSideProps<HomePageProps>({
  useSession: true,
  useSSG: true,
  resolver: async ({ ssg, ctx, session, features }) => {
    if (!ssg) return { props: {} };

    if (!features?.homeFirstBlockSsr) {
      await prefetchHomePageForSsr(ssg);
      return { props: {} };
    }

    await prefetchHomePageForSsr(ssg, { req: ctx.req, session, features });
    // The prefetched block renders on the server, so its shuffle must match the browser's.
    return { props: { homeShuffleSeed: newHomeBlockShuffleSeed() } };
  },
});

function Home({ homeShuffleSeed }: HomePageProps) {
  return <PersonalizedHomepage shuffleSeed={homeShuffleSeed} />;
}

export default Page(Home, {
  announcements: <Announcements className="mb-3" />,
  InnerLayout: FeedLayout,
  browsingLevel: publicBrowsingLevelsFlag,
});
