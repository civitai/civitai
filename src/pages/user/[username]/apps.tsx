import { Box, Center, Container, Loader } from '@mantine/core';
import { useRouter } from 'next/router';

import { NotFound } from '~/components/AppLayout/NotFound';
import { Page } from '~/components/AppLayout/Page';
import { UserAppsGrid } from '~/components/Apps/UserAppsGrid';
import { UserProfileLayout } from '~/components/Profile/ProfileLayout2';
import { canOpenProfileApps } from '~/components/Profile/profile-apps-tab';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { getUserBannedAtByUsername } from '~/server/services/user-banned-at.service';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { trpc } from '~/utils/trpc';

export const getServerSideProps = createServerSideProps({
  useSSG: true,
  resolver: async ({ ctx, features, ssg, session }) => {
    // The store-access half of the profile tab's predicate: no store access, no page. The page
    // does not require an app count, so a direct link renders (empty) for a profile with none.
    if (!canOpenProfileApps(features, null)) return { notFound: true };

    const username = ctx.query.username as string;
    const user = await getUserBannedAtByUsername(username);
    if (user?.bannedAt)
      return {
        redirect: { destination: `/user/${username}`, permanent: true },
      };

    await Promise.all([
      ssg?.userProfile.get.prefetch({ username }),
      ssg?.userProfile.overview.prefetch({ username }),
      // The layout's header filters its cover through these, so without them no cover is rendered.
      prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
    ]);
  },
});

function UserAppsPage() {
  const router = useRouter();
  const features = useFeatureFlags();
  const username = (router.query.username as string) ?? '';
  const { data: user, isLoading } = trpc.userProfile.get.useQuery(
    { username },
    { enabled: !!username }
  );

  if (!username) return <NotFound />;
  if (isLoading)
    return (
      <Box mt="md">
        <Center>
          <Loader />
        </Center>
      </Box>
    );
  if (!user || !canOpenProfileApps(features, user)) return <NotFound />;

  // The `/apps` store narrowed to this developer: what it hides from a viewer, this hides too.
  return (
    <Container size="xl" py="md">
      <UserAppsGrid userId={user.id} />
    </Container>
  );
}

export default Page(UserAppsPage, { getLayout: UserProfileLayout });
