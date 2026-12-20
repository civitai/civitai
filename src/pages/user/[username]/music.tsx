import { Page } from '~/components/AppLayout/Page';
import { UserMediaInfinite } from '~/components/Image/Infinite/UserMediaInfinite';
import { UserProfileLayout } from '~/components/Profile/ProfileLayout2';
import { getUserBannedAtByUsername } from '~/server/services/user-banned-at.service';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import {
  prefetchProfileLayoutForSsr,
  profileLayoutSeedProps,
} from '~/server/utils/profile-layout-ssr';
import { MediaType } from '~/shared/utils/prisma/enums';

export const getServerSideProps = createServerSideProps({
  useSSG: true,
  resolver: async ({ ctx, ssg, features, session }) => {
    if (!features?.music) return { notFound: true };
    const username = ctx.query.username as string;
    const user = await getUserBannedAtByUsername(username);

    if (user?.bannedAt)
      return {
        redirect: { destination: `/user/${username}`, permanent: true },
      };

    await prefetchProfileLayoutForSsr({ ssg, username, req: ctx.req, session, features });
    return { props: profileLayoutSeedProps({ req: ctx.req, features }) };
  },
});

export default Page(
  function () {
    return <UserMediaInfinite type={MediaType.audio} />;
  },
  { getLayout: UserProfileLayout }
);
