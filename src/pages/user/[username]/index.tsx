import { Anchor, Center, Loader, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconCloudOff } from '@tabler/icons-react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import React, { useMemo } from 'react';
import { NotFound } from '~/components/AppLayout/NotFound';
import { Page } from '~/components/AppLayout/Page';
import { UserProfileLayout } from '~/components/Profile/ProfileLayout2';
import { useMilestoneLanding } from '~/components/CreatorJourney/useMilestoneLanding';
import {
  getAllAvailableProfileSections,
  getShowcaseSectionByKey,
  shouldDisplayUserNullState,
} from '~/components/Profile/profile.utils';
import { ProfileSectionComponent } from '~/components/Profile/profile-section-components';
import { CustomShowcaseSection } from '~/components/Profile/Sections/CustomShowcaseSection';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { overviewFolders } from '~/components/Profile/Folders/folder-rows';
import sectionClasses from '~/components/Profile/ProfileSection.module.css';
import clsx from 'clsx';

import type { ProfileSectionSchema, ProfileSectionType } from '~/server/schema/user-profile.schema';
import { userPageQuerySchema } from '~/server/schema/user.schema';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { profileLayoutSeedProps } from '~/server/utils/profile-layout-ssr';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { resolveSsrPrefetchCohort } from '~/server/utils/ssr-skip-prefetch';
import { parseMilestoneShareToken } from '~/shared/constants/creator-journey.constants';
import { removeEmpty } from '~/utils/object-helpers';
import { trpc } from '~/utils/trpc';

export const getServerSideProps = createServerSideProps({
  useSSG: true,
  resolver: async ({ ssg, ctx, session, features }) => {
    const { username, id } = userPageQuerySchema.parse(ctx.params);
    let deferredSsr = false;
    if (username) {
      // `ssrSignedInSkipPrefetchUser`: `skip` keeps the profile, its overview and the milestone
      // check, which decide the layout's NotFound, its blocked-by-them panel and every tag of its
      // `<head>` (title, description, og:image, canonical, noindex), plus the hidden preferences
      // (the panel for a creator the viewer blocked), and leaves the creator card's
      // `user.getCreator` to the client. The header renders in full from the profile (its cover is
      // usually the page's largest paint); the sidebar and sections render as a loading shell until
      // the client has mounted (`ProfileLayout2`).
      deferredSsr =
        resolveSsrPrefetchCohort({ ctx, session, features, route: '/user/[username]' }) === 'skip';
      // Prefetch under the route's own spelling, not the slugified `username`: the layout queries
      // `router.query.username` as-is, and a lowercased key misses for `/user/JustMaier`, so the
      // server render (and every crawler's og:image) falls back to the empty profile meta.
      const routeUsername = ctx.params?.username as string;
      const milestone = parseMilestoneShareToken(ctx.query.milestone);
      const [, profile] = await Promise.all([
        deferredSsr ? undefined : ssg?.user.getCreator.prefetch({ username: routeUsername }),
        milestone
          ? ssg?.userProfile.get.fetch({ username: routeUsername }).catch(() => null)
          : ssg?.userProfile.get.prefetch({ username: routeUsername }).then(() => null),
        ssg?.userProfile.overview.prefetch({ username: routeUsername }),
        // The cover is filtered through these; without them the server renders none.
        prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
      ]);
      // Crawlers read og:image from the server render, so whether `?milestone=` swaps it is decided here.
      if (ssg && milestone && profile)
        await ssg.creatorJourney.isMilestoneShareable.prefetch({
          userId: profile.id,
          milestone,
        });
    }

    return {
      // `deferredSsr` only on `skip`, so every other arm's props are exactly what they were.
      props: removeEmpty({
        id,
        username,
        ...(deferredSsr ? { deferredSsr } : {}),
        ...profileLayoutSeedProps({ req: ctx.req, features }),
      }),
    };
  },
});

function ProfileOverview() {
  const router = useRouter();
  const { username } = router.query as { username: string };

  const { isLoading, data: user } = trpc.userProfile.get.useQuery({
    username,
  });
  const { data: userOverview } = trpc.userProfile.overview.useQuery({ username });

  useMilestoneLanding(user);
  const { profileShowcases, profileRedesign, music, profileFolders } = useFeatureFlags();
  const withFolders = !!profileRedesign && !!profileFolders;
  const showcaseSections = useMemo(
    () => (profileShowcases ? user?.profile?.showcaseSections ?? [] : []),
    [profileShowcases, user]
  );

  const sections = useMemo(
    () =>
      !user
        ? []
        : getAllAvailableProfileSections(
            user.profile?.profileSectionsSettings as ProfileSectionSchema[],
            showcaseSections
          ).filter(
            (section) =>
              section.enabled &&
              // The sidebar draws it.
              section.key !== 'holiday' &&
              (profileRedesign || section.key !== 'recent') &&
              (music || section.key !== 'music') &&
              (withFolders || section.key !== 'folders')
          ),
    [user, showcaseSections, profileRedesign, music, withFolders]
  );

  // The same query as the Folders section, so the two share one request.
  const foldersSection = sections.find((section) => section.key === 'folders');
  const browsingLevel = useBrowsingLevelDebounced();
  const { data: folderData } = trpc.profileFolders.getAll.useQuery(
    { userId: user?.id ?? 0, browsingLevel },
    { enabled: !!user && !!foldersSection }
  );
  const folderCount = folderData
    ? overviewFolders(folderData.rows, foldersSection?.folderIds).length
    : undefined;

  if (isLoading) {
    return (
      <Center mt="md">
        <Loader />
      </Center>
    );
  }

  if (!user) {
    return <NotFound />;
  }

  const shouldDisplayUserNullStateBool = shouldDisplayUserNullState({
    overview: userOverview,
    userWithProfile: user,
    showcaseSections,
    withRecentSection: profileRedesign,
    withMusicSection: !!music,
    withFoldersSection: withFolders,
    folderCount,
  });

  return (
    <>
      {shouldDisplayUserNullStateBool ? (
        <Stack>
          <Stack align="center" py="lg">
            <ThemeIcon size={128} radius={100}>
              <IconCloudOff size={80} />
            </ThemeIcon>
            <Text size="lg" maw={600} align="center">
              {user.bannedAt ? (
                <Text span>
                  This user account has been banned due to a violation of Civitai&apos;s Terms of
                  Service. For more details on our policies, please refer to the{' '}
                  <Link href="/content/tos" legacyBehavior passHref>
                    <Anchor>Terms of Service</Anchor>
                  </Link>{' '}
                  and{' '}
                  <Link href="/safety" legacyBehavior passHref>
                    <Anchor>Safety Center</Anchor>
                  </Link>{' '}
                  pages.
                </Text>
              ) : (
                "This user hasn't posted any content, or has chosen not to display anything at the moment. Check back later to see if they've shared something new!"
              )}
            </Text>
          </Stack>
        </Stack>
      ) : (
        <SectionsContainer panels={profileRedesign}>
          {sections.map((section) => {
            const showcase = getShowcaseSectionByKey(section.key, showcaseSections);
            const Section = showcase
              ? undefined
              : ProfileSectionComponent[section.key as ProfileSectionType];
            // Useful if we remove a section :)
            if (!showcase && !Section) return null;

            const content = showcase ? (
              <CustomShowcaseSection
                section={showcase}
                user={{ ...user, username: user.username as string }}
              />
            ) : (
              Section && (
                <Section
                  // Keep typescript happy.
                  user={{ ...user, username: user.username as string }}
                />
              )
            );

            if (!profileRedesign)
              return <React.Fragment key={section.key}>{content}</React.Fragment>;

            return (
              <div
                key={section.key}
                className={clsx(
                  sectionClasses.panelCell,
                  section.width === 'half' && sectionClasses.panelCellHalf
                )}
              >
                {content}
              </div>
            );
          })}
        </SectionsContainer>
      )}
    </>
  );
}

function SectionsContainer({ panels, children }: { panels: boolean; children: React.ReactNode }) {
  if (panels) return <div className={sectionClasses.panelLayout}>{children}</div>;
  return <Stack gap={0}>{children}</Stack>;
}

export default Page(ProfileOverview, {
  getLayout: UserProfileLayout,
});
