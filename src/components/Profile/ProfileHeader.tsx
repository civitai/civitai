import { Alert, Group, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconBellFilled } from '@tabler/icons-react';

import { trpc } from '~/utils/trpc';
import React, { useMemo } from 'react';

import { MediaHash } from '~/components/ImageHash/ImageHash';
import { CreatorAnnouncementsCarousel } from '~/components/Announcements/CreatorAnnouncementsCarousel';
import { CreatorAnnouncementsEntry } from '~/components/Announcements/CreatorAnnouncementsEntry';
import { useQueryCreatorAnnouncements } from '~/components/Announcements/creator-announcements.utils';
import { ProfileNavigation } from '~/components/Profile/ProfileNavigation';
import { ProfileSidebar } from '~/components/Profile/ProfileSidebar';
import { shouldShowProfileMessage } from '~/components/Profile/profile.utils';
import { DaysFromNow } from '~/components/Dates/DaysFromNow';
import { CustomMarkdown } from '~/components/Markdown/CustomMarkdown';
import rehypeRaw from 'rehype-raw';
import remarkGfm from 'remark-gfm';
import { useContainerSmallerThan } from '~/components/ContainerProvider/useContainerSmallerThan';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { ImageContextMenu } from '~/components/Image/ContextMenu/ImageContextMenu';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import classes from './ProfileHeader.module.scss';
import sidebarSurface from './ProfileSidebarSurface.module.scss';
import clsx from 'clsx';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { constants } from '~/server/common/constants';

export function ProfileHeader({ username }: { username: string }) {
  const { data: user } = trpc.userProfile.get.useQuery({
    username,
  });
  const isMobile = useContainerSmallerThan('sm');
  const features = useFeatureFlags();
  const {
    announcements,
    isLoading: announcementsLoading,
    isError: announcementsErrored,
  } = useQueryCreatorAnnouncements(user?.id);

  const cover = user?.profile?.coverImage;
  const images = useMemo(
    () =>
      cover
        ? [cover].map((image) => ({ ...image, tagIds: image.tags.map((x) => x.id) }))
        : undefined,
    [cover]
  );
  const { items } = useApplyHiddenPreferences({
    type: 'images',
    data: images,
    allowLowerLevels: true,
  });
  const image = items[0];

  if (!user) {
    return null;
  }

  const { profile } = user;

  const renderCoverImage = () => {
    if (!image) {
      return null;
    }

    return (
      <div
        className={classes.coverImageWrapper}
        style={
          {
            '--cover-image-size-desktop': `${constants.profile.coverImageAspectRatio * 100}%`,
            '--cover-image-size-mobile': `${
              (features.profileRedesign
                ? constants.profile.redesignMobileCoverImageAspectRatio
                : constants.profile.mobileCoverImageAspectRatio) * 100
            }%`,
          } as React.CSSProperties
        }
      >
        <div className={classes.coverImage}>
          <ImageGuard2 image={image}>
            {(safe) => (
              <>
                {!safe ? (
                  <MediaHash {...image} style={{ width: '100%', height: '100%' }} />
                ) : features.profileRedesign ? (
                  // Fill the box so a cover wider than it doesn't leave bands above and below.
                  // EdgeVideo ignores className, so the fill goes through style and wrapperProps.
                  // transform-none undoes the `.coverImage > div` centring translate.
                  <div className="absolute inset-0 transform-none">
                    <EdgeMedia
                      src={image.url}
                      name={image.name ?? image.id.toString()}
                      alt={image.name ?? undefined}
                      type={image.type}
                      width={Math.min(image.width ?? 1920, 1920)}
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      wrapperProps={{ className: 'size-full' }}
                    />
                  </div>
                ) : (
                  <EdgeMedia
                    src={image.url}
                    name={image.name ?? image.id.toString()}
                    alt={image.name ?? undefined}
                    type={image.type}
                    width={Math.min(image.width ?? 1920, 1920)}
                    style={{ maxWidth: '100%' }}
                    className="w-full max-w-full absolute-center"
                  />
                )}
                <div className={classes.coverImageNsfwActions}>
                  <ImageGuard2.BlurToggle className="absolute left-2 top-2 z-10" />
                  <ImageContextMenu image={image} className="absolute right-2 top-2 z-10" />
                </div>
              </>
            )}
          </ImageGuard2>
        </div>
      </div>
    );
  };

  const renderMessage = () => {
    if (
      !shouldShowProfileMessage({
        message: profile.message,
        userMuted: user.muted,
        announcementCount: announcements.length,
      })
    ) {
      return;
    }

    return (
      <Alert px="xs" className={classes.message}>
        <Group gap="xs" wrap="nowrap">
          <ThemeIcon size={32} variant="transparent" p={0}>
            <IconBellFilled />
          </ThemeIcon>
          <Stack gap={0}>
            <Text component="div">
              <CustomMarkdown
                rehypePlugins={[rehypeRaw, remarkGfm]}
                allowedElements={['a', 'p']}
                unwrapDisallowed
              >
                {profile.message}
              </CustomMarkdown>
            </Text>
            {profile.messageAddedAt && (
              <Text c="dimmed" size="xs">
                <DaysFromNow date={profile.messageAddedAt} />
              </Text>
            )}
          </Stack>
        </Group>
      </Alert>
    );
  };

  const renderAnnouncements = () => (
    <>
      {!user.muted && <CreatorAnnouncementsCarousel userId={user.id} className="container" />}
      <CreatorAnnouncementsEntry
        userId={user.id}
        userMuted={user.muted}
        announcementCount={announcements.length}
        announcementsLoading={announcementsLoading}
        announcementsErrored={announcementsErrored}
        className="container"
      />
      {renderMessage()}
    </>
  );

  const renderTabs = () => (
    <>
      {/* The site's sub-navigation has nothing left in it on a redesigned profile. */}
      <style>{'[data-subnav]:empty{display:none}'}</style>
      <div data-profile-bar className="rounded-xl bg-gray-1 p-1 dark:bg-dark-6">
        <ProfileNavigation username={username} />
      </div>
    </>
  );

  if (isMobile && features.profileRedesign) {
    return (
      <div className="flex flex-col gap-3">
        {/* `data-profile-sidebar` takes the member's sidebar colour (ProfilePageCustomization). */}
        <div data-profile-sidebar className={clsx(classes.profileSection, sidebarSurface.mobile)}>
          <ProfileSidebar username={username} />
        </div>
        {renderCoverImage()}
        {renderTabs()}
        {renderAnnouncements()}
      </div>
    );
  }

  if (isMobile) {
    return (
      <div className="flex flex-col gap-3">
        {renderAnnouncements()}
        <div className="flex flex-col">
          {renderCoverImage()}
          <div
            className={clsx(classes.profileSection, {
              [classes.profileSectionWithCoverImage]: !!image,
            })}
          >
            <ProfileSidebar username={username} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <Stack>
      {renderCoverImage()}
      {features.profileRedesign && renderTabs()}
      {renderAnnouncements()}
    </Stack>
  );
}
