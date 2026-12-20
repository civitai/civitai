import { trpc } from '~/utils/trpc';
import { profileContentClassName } from '~/components/Profile/profile-content-class';
import { ProfileSidebar } from '~/components/Profile/ProfileSidebar';
import sidebarSurface from '~/components/Profile/ProfileSidebarSurface.module.scss';
import clsx from 'clsx';

import React, { useMemo } from 'react';

import { Box, Skeleton, Stack, Text } from '@mantine/core';
import { constants } from '~/server/common/constants';
import { Menu } from '~/components/MantineOverlays';
import { IconBan, IconDotsVertical, IconFlag } from '@tabler/icons-react';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { openReportModal } from '~/components/Dialog/triggers/report';
import { ReportEntity } from '~/shared/utils/report-helpers';
import { Meta } from '~/components/Meta/Meta';
import { buildProfileMeta } from '~/components/Profile/profile-meta';
import { env } from '~/env/client';
import { TrackView } from '~/components/TrackView/TrackView';
import { useHiddenPreferencesData } from '~/hooks/hidden-preferences';
import { useSpotlight } from '~/hooks/useSpotlight';
import { useSsrDeferredShell } from '~/hooks/useSsrDeferredShell';
import { PageLoader } from '~/components/PageLoader/PageLoader';
import { NoContent } from '~/components/NoContent/NoContent';
import { useRouter } from 'next/router';
import { AppLayout } from '~/components/AppLayout/AppLayout';
import { SubnavProfileNavigation } from '~/components/Profile/ProfileNavigation';
import { ProfileHeader } from '~/components/Profile/ProfileHeader';
import { ProfilePageCustomization } from '~/components/Profile/ProfilePageCustomization';
import { ProfileInitialMobileProvider } from '~/components/Profile/useProfileRedesignLayout';
import { usePathname } from 'next/navigation';
import { profileSchemaImageUrl } from '~/components/Meta/safe-schema-image';
import { ogImageUrl } from '~/components/Meta/og-image-url';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { BlockUserButton } from '~/components/HideUserButton/BlockUserButton';
import type { UserWithCosmetics } from '~/server/selectors/user.selector';
import { outerCardStyle } from '~/components/Buzz/CryptoDeposit/crypto-deposit.constants';
import {
  milestoneOgEndpoint,
  parseMilestoneShareToken,
} from '~/shared/constants/creator-journey.constants';

export function ProfileLayout2({
  children,
  deferredSsr,
  initialMobile,
}: {
  children: React.ReactNode;
  /** The `ssrSignedInSkipPrefetchUser` `skip` arm, from `/user/[username]`'s page props. */
  deferredSsr?: boolean;
  /**
   * The request's device guess (`profileLayoutSeedProps`, under `profileUaLayoutSeed`), from the
   * page props: the phone or wider layout until the container is measured. Undefined: wider.
   */
  initialMobile?: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { username } = router.query as { username: string };
  const milestone = parseMilestoneShareToken(router.query.milestone);

  const { isInitialLoading, data: user } = trpc.userProfile.get.useQuery({ username });
  const { data: milestoneShareable } = trpc.creatorJourney.isMilestoneShareable.useQuery(
    { userId: user?.id ?? 0, milestone: milestone ?? 'spark' },
    { enabled: !!user && !!milestone }
  );
  const blockedByThem = !!(user && 'blockedByThem' in user && user.blockedByThem);
  const { data: overview } = trpc.userProfile.overview.useQuery(
    { username },
    { enabled: !blockedByThem }
  );
  const { blockedUsers } = useHiddenPreferencesData();
  const isBlocked = blockedUsers.some((x) => x.id === user?.id);
  // `ssrSignedInSkipPrefetchUser`: getServerSideProps prefetched what the `<head>`, the NotFound,
  // the blocked-by-them panel and the header cover read, but not the creator card, so the server
  // renders a skeleton in the sidebar's column and a loader in place of the sections. The header's
  // phone layout is the only one that reads the creator card; the server takes the wider layout
  // unless `initialMobile` seeds the phone one, whose creator card then loads on the client.
  const deferredShell = useSsrDeferredShell(deferredSsr);

  const stats = user?.stats;

  // SEO: deindex inactive accounts and empty subpages so they migrate from
  // "Crawled — currently not indexed" to "Excluded by noindex tag" and stop
  // dragging on site-wide quality. See docs/seo-thin-page-deindexing-plan.md.
  const deIndex = useMemo(() => {
    if (!user) return true;
    if (user.deletedAt || user.bannedAt) return true;

    const hasContent =
      (overview?.modelCount ?? 0) > 0 ||
      (overview?.postCount ?? 0) > 0 ||
      (overview?.imageCount ?? 0) > 0 ||
      (overview?.videoCount ?? 0) > 0 ||
      (overview?.articleCount ?? 0) > 0 ||
      (overview?.comicCount ?? 0) > 0;

    const isThin =
      !hasContent && (user.stats?.followerCountAllTime ?? 0) < 10 && !user.rank?.leaderboardRank;
    if (isThin) return true;

    const subpage = pathname?.match(/^\/user\/[^/]+\/([\w-]+)/)?.[1];
    if (subpage) {
      const subpageCounts: Record<string, number | undefined> = {
        models: overview?.modelCount,
        posts: overview?.postCount,
        images: overview?.imageCount,
        videos: overview?.videoCount,
        articles: overview?.articleCount,
        comics: overview?.comicCount,
        collections: overview?.collectionCount,
        '3d-models': overview?.model3dCount,
      };
      if (subpageCounts[subpage] === 0) return true;
    }

    return false;
  }, [user, overview, pathname]);

  const profileMeta = useMemo(
    () =>
      user?.username
        ? buildProfileMeta({
            username: user.username,
            overview,
            followers: user.stats?.followerCountAllTime,
          })
        : undefined,
    [user?.username, user?.stats?.followerCountAllTime, overview]
  );

  const userMetaImage = profileSchemaImageUrl(user?.profilePicture);
  const ogEndpoint = user ? milestoneOgEndpoint(user.id, milestone, milestoneShareable) : undefined;
  // A shared milestone link previews its card. Telegram takes the JSON-LD page image over og:image
  // (the profile link previewed the avatar there), so the schema names the card as well.
  const pageImage = ogEndpoint ? ogImageUrl(ogEndpoint) : userMetaImage;
  const metaSchema =
    user && user.username
      ? {
          '@context': 'https://schema.org',
          '@type': 'ProfilePage',
          name: `${user.username} Creator Profile`,
          description: profileMeta?.description,
          primaryImageOfPage: {
            '@type': 'ImageObject',
            contentUrl: pageImage,
          },
          mainEntity: {
            '@type': 'Person',
            name: user.username,
            image: pageImage,
            url: `${env.NEXT_PUBLIC_BASE_URL as string}/user/${username}`,
            interactionStatistic: stats
              ? [
                  {
                    '@type': 'InteractionCounter',
                    interactionType: 'http://schema.org/FollowAction',
                    userInteractionCount: stats.followerCountAllTime,
                  },
                  {
                    '@type': 'InteractionCounter',
                    interactionType: 'http://schema.org/LikeAction',
                    userInteractionCount: stats.thumbsUpCountAllTime,
                  },
                  {
                    '@type': 'InteractionCounter',
                    interactionType: 'http://schema.org/DownloadAction',
                    userInteractionCount: stats.downloadCountAllTime,
                  },
                ]
              : undefined,
          },
        }
      : undefined;

  return (
    <ProfileInitialMobileProvider value={initialMobile}>
      {user && user.username && stats && !blockedByThem ? (
        <Meta
          title={profileMeta?.title ?? `${user.username} | Civitai`}
          description={profileMeta?.description}
          images={user.profilePicture}
          ogEndpoint={ogEndpoint}
          canonical={pathname}
          schema={metaSchema}
          deIndex={deIndex}
        />
      ) : (
        <Meta
          title={`${user?.username ?? username} Creator Profile | Civitai`}
          description={`Learn more about ${user?.username ?? username} on Civitai.`}
          canonical={pathname}
          deIndex
        />
      )}
      {user && !blockedByThem && (
        <TrackView entityId={user.id} entityType="User" type="ProfileView" />
      )}
      <AppLayout
        loading={isInitialLoading}
        notFound={!user || !user.username}
        left={
          // The shell keeps the sidebar's column (skeleton inside) so the main area's position and
          // width match the full page.
          blockedByThem ? null : (
            <div
              data-profile-sidebar
              className={clsx(
                'scroll-area relative min-h-full w-[320px] border-r border-gray-3 bg-gray-0 @max-sm:hidden dark:border-dark-4 dark:bg-dark-6 [&:has([data-profile-redesign])]:overscroll-none',
                sidebarSurface.desktop
              )}
            >
              {deferredShell ? <ProfileSidebarSkeleton /> : <ProfileSidebar username={username} />}
            </div>
          )
        }
        subNav={blockedByThem ? null : <SubnavProfileNavigation username={username} />}
        announcements={false}
      >
        <div className={profileContentClassName} data-profile-content>
          {blockedByThem && user ? (
            <BlockedByThemPanel user={user} />
          ) : isBlocked ? (
            <div className="mx-auto flex h-full items-center">
              <NoContent message="Unable to display content because you have blocked this user" />
            </div>
          ) : (
            // The shell keeps the header, whose cover is usually the page's largest paint, at the
            // same place in the tree, so the cover's <img> survives the switch to the full page.
            <>
              {user && <ProfilePageCustomization userId={user.id} />}
              <ProfileHeader username={username} />
              {deferredShell ? <PageLoader /> : children}
            </>
          )}
        </div>
      </AppLayout>
    </ProfileInitialMobileProvider>
  );
}

/** The sidebar's placeholder in the deferred shell. Reads no query, so it needs no prefetch. */
function ProfileSidebarSkeleton() {
  return (
    <Stack gap="md" p="md" pt={constants.profile.sidebarAvatarTop} aria-busy="true">
      <Skeleton circle height={88} />
      <Skeleton height={20} width="60%" />
      <Skeleton height={14} width="40%" />
      <Skeleton height={36} radius="xl" />
      <Skeleton height={14} />
      <Skeleton height={14} width="80%" />
    </Stack>
  );
}

function BlockedByThemPanel({ user }: { user: Partial<UserWithCosmetics> & { id: number } }) {
  const { spotlightRef, handleMouseMove, handleMouseLeave } = useSpotlight({
    size: 250,
    color: 'rgba(239,68,68,0.18)',
  });

  return (
    <div className="flex min-h-[calc(100vh-200px)] items-center justify-center">
      <div
        className="relative flex w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-dark-4 md:flex-row"
        style={outerCardStyle}
      >
        <Menu position="bottom-end" withinPortal>
          <Menu.Target>
            <LegacyActionIcon
              variant="subtle"
              color="gray"
              radius="xl"
              className="absolute right-3 top-3 z-20 text-gray-0/80 hover:bg-white/10 hover:text-white"
              aria-label="Blocked user actions"
            >
              <IconDotsVertical size={18} />
            </LegacyActionIcon>
          </Menu.Target>
          <Menu.Dropdown>
            <LoginRedirect reason="report-user">
              <Menu.Item
                leftSection={<IconFlag size={14} stroke={1.5} />}
                onClick={() =>
                  openReportModal({ entityType: ReportEntity.User, entityId: user.id })
                }
              >
                Report user
              </Menu.Item>
            </LoginRedirect>
          </Menu.Dropdown>
        </Menu>
        <div
          className="relative flex w-full flex-col items-center justify-center gap-4 overflow-hidden bg-gradient-to-b from-red-9/30 via-red-9/15 to-red-9/5 px-10 py-12 md:w-2/5 md:bg-gradient-to-br"
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
        >
          <div
            ref={spotlightRef}
            className="pointer-events-none absolute inset-0 transition-opacity duration-500"
            style={{ opacity: 0 }}
          />
          <div className="pointer-events-none absolute -bottom-16 -left-16 size-48 rounded-full bg-red-9/10 blur-3xl" />
          <div className="bg-orange-9/8 pointer-events-none absolute -right-12 -top-12 size-36 rounded-full blur-3xl" />

          <Box className="relative rounded-full shadow-lg shadow-red-9/40 ring-4 ring-red-9/40 ring-offset-2 ring-offset-transparent">
            <UserAvatar user={user} avatarSize={96} size="xl" radius={1000} />
          </Box>

          <Text
            fw={800}
            className="font-display relative text-center text-2xl leading-tight tracking-tight text-gray-0"
          >
            You&apos;ve been
            <br />
            blocked
          </Text>
        </div>

        <div className="flex w-full flex-1 flex-col gap-6 border-t border-gray-200 px-8 py-10 md:border-l md:border-t-0 md:px-10 dark:border-white/5">
          <div className="flex flex-col gap-1">
            <Text size="lg" fw={600} className="text-gray-1">
              <Text component="span" inherit fw={700} className="text-red-4">
                {user.username}
              </Text>{' '}
              has blocked you
            </Text>
            <Text size="sm" className="text-dimmed">
              Their profile and content are hidden from you. You can still block them on your end to
              prevent further interactions on your own posts.
            </Text>
          </div>

          <BlockUserButton
            userId={user.id}
            label="Block them"
            unblockLabel="Unblock them"
            variant="filled"
            color="red"
            size="lg"
            radius="md"
            leftSection={<IconBan size={18} />}
            className="mt-1 w-full shadow-md shadow-red-9/25 md:w-auto md:self-start"
          />
        </div>
      </div>
    </div>
  );
}

// `page` is the page with its props; only `/user/[username]` ever sets `deferredSsr`, and only
// `profileLayoutSeedProps` sets `initialMobile`.
export const UserProfileLayout = (page: React.ReactElement) => {
  const props = page.props as { deferredSsr?: boolean; initialMobile?: boolean };
  return (
    <ProfileLayout2 deferredSsr={props.deferredSsr} initialMobile={props.initialMobile}>
      {page}
    </ProfileLayout2>
  );
};
