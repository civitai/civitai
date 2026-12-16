import { Alert, Anchor, Group, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconBellFilled } from '@tabler/icons-react';

import { trpc } from '~/utils/trpc';
import React, { useMemo } from 'react';

import { MediaHash } from '~/components/ImageHash/ImageHash';
import { CreatorAnnouncementsCarousel } from '~/components/Announcements/CreatorAnnouncementsCarousel';
import { CreatorAnnouncementsEntry } from '~/components/Announcements/CreatorAnnouncementsEntry';
import { useQueryCreatorAnnouncements } from '~/components/Announcements/creator-announcements.utils';
import { ProfileNavigation } from '~/components/Profile/ProfileNavigation';
import { ProfileSidebar } from '~/components/Profile/ProfileSidebar';
import { useProfileRedesignLayout } from '~/components/Profile/useProfileRedesignLayout';
import { ProfileCoverFill } from '~/components/Profile/ProfileCoverFill';
import { shouldShowProfileMessage } from '~/components/Profile/profile.utils';
import { hideForBannedOwner } from '~/shared/utils/banned-profile';
import { DaysFromNow } from '~/components/Dates/DaysFromNow';
import { CustomMarkdown } from '~/components/Markdown/CustomMarkdown';
import rehypeRaw from 'rehype-raw';
import remarkGfm from 'remark-gfm';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { ImageContextMenu } from '~/components/Image/ContextMenu/ImageContextMenu';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import classes from './ProfileHeader.module.scss';
import sidebarSurface from './ProfileSidebarSurface.module.scss';
import clsx from 'clsx';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { openUserProfileEditModal } from '~/components/Dialog/triggers/user-profile-edit';
import { constants } from '~/server/common/constants';

export function ProfileHeader({ username }: { username: string }) {
  const { data: user } = trpc.userProfile.get.useQuery({
    username,
  });
  const { isMobile, redesign } = useProfileRedesignLayout();
  const currentUser = useCurrentUser();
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
  const isOwner = currentUser?.id === user.id;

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
              (redesign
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
                ) : redesign ? (
                  <ProfileCoverFill image={image} />
                ) : (
                  <EdgeMedia
                    src={image.url}
                    name={image.name ?? image.id.toString()}
                    alt={image.name ?? undefined}
                    type={image.type}
                    width={Math.min(image.width ?? 1920, 1920)}
                    // The cover heads the profile and is usually its largest paint: load it at once.
                    priority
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
        userBanned: hideForBannedOwner({
          bannedAt: user.bannedAt,
          isOwner,
          isModerator: currentUser?.isModerator,
        }),
        announcementCount: announcements.length,
      })
    ) {
      return;
    }

    const content = (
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
        {redesign && isOwner && (
          <Anchor
            component="button"
            size="xs"
            className="ml-auto shrink-0 self-start"
            onClick={() => openUserProfileEditModal({ initialTab: 'page' })}
          >
            Remove in profile settings
          </Anchor>
        )}
      </Group>
    );

    if (!redesign) {
      return (
        <Alert px="xs" className={classes.message}>
          {content}
        </Alert>
      );
    }

    // A member's card colour and page background apply here as on the profile's panels.
    return (
      <div data-profile-card className={classes.redesignMessage}>
        {content}
      </div>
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

  // Phones keep the tabs in the site sub-navigation (`SubnavProfileNavigation`).
  if (isMobile && redesign) {
    return (
      <div data-profile-redesign-header className="flex flex-col gap-3 pt-3">
        {/* `data-profile-sidebar` takes the member's sidebar colour (ProfilePageCustomization). */}
        <div
          data-profile-sidebar
          className={clsx(
            'relative overflow-hidden rounded-xl border border-gray-3 dark:border-dark-4',
            sidebarSurface.mobile
          )}
        >
          <ProfileSidebar username={username} />
        </div>
        {renderCoverImage()}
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
    <Stack data-profile-redesign-header={redesign || undefined}>
      {renderCoverImage()}
      {redesign && renderTabs()}
      {renderAnnouncements()}
    </Stack>
  );
}
