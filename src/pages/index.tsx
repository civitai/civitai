import { Announcements } from '~/components/Announcements/Announcements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { Home as PersonalizedHomepage } from '~/pages/home';
import { resolveHomePageProps } from '~/server/utils/home-page-ssr';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

type HomePageProps = {
  /** Set when the server render prefetched the first block of cards (`homeFirstBlockSsr`). */
  homeShuffleSeed?: number;
};

export const getServerSideProps = createServerSideProps<HomePageProps>({
  useSession: true,
  useSSG: true,
  resolver: ({ ssg, ctx, session, features }) =>
    resolveHomePageProps(ssg, { req: ctx.req, session, features }),
});

function Home({ homeShuffleSeed }: HomePageProps) {
  return <PersonalizedHomepage shuffleSeed={homeShuffleSeed} />;
}

export default Page(Home, {
  announcements: <Announcements className="mb-3" />,
  InnerLayout: FeedLayout,
  browsingLevel: publicBrowsingLevelsFlag,
});
