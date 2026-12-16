import { Center, Loader, Text } from '@mantine/core';
import { useRouter } from 'next/router';
import { Page } from '~/components/AppLayout/Page';
import { ProfileAchievementsList } from '~/components/CreatorJourney/ProfileAchievements';
import { useProfileAchievements } from '~/components/CreatorJourney/useProfileAchievements';
import { UserProfileLayout } from '~/components/Profile/ProfileLayout2';
import { getUserBannedAtByUsername } from '~/server/services/user-banned-at.service';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { parseMilestoneShareToken } from '~/shared/constants/creator-journey.constants';
import { trpc } from '~/utils/trpc';

export const getServerSideProps = createServerSideProps({
  useSSG: true,
  resolver: async ({ ctx, features, ssg, session }) => {
    const username = ctx.query.username as string;

    // The nav hides the tab; this closes the URL.
    if (!features?.creatorJourney)
      return { redirect: { destination: `/user/${username}`, permanent: false } };
    const user = await getUserBannedAtByUsername(username);
    if (user?.bannedAt) return { redirect: { destination: `/user/${username}`, permanent: false } };

    // Not prefetched: an owner sees their secret achievements by name, and an SSG prefetch has no viewer.
    await Promise.all([
      ssg?.userProfile.get.prefetch({ username }),
      ssg?.userProfile.overview.prefetch({ username }),
      // The layout's header filters its cover through these, so without them no cover is rendered.
      prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
    ]);
  },
});

function AchievementsPage() {
  const router = useRouter();
  const username = router.query.username as string;
  const spotlight = parseMilestoneShareToken(router.query.milestone);
  const { data: user } = trpc.userProfile.get.useQuery({ username }, { enabled: !!username });
  const { data, count, isLoading } = useProfileAchievements(user?.id, spotlight);

  if (!user || isLoading)
    return (
      <Center mt="md">
        <Loader />
      </Center>
    );

  if (!data || count === 0)
    return (
      <Text c="dimmed" ta="center" py="xl">
        No Creator Journey achievements yet.
      </Text>
    );

  return (
    <div className="py-6">
      <ProfileAchievementsList data={data} userId={user.id} spotlight={spotlight} />
    </div>
  );
}

export default Page(AchievementsPage, { getLayout: UserProfileLayout });
