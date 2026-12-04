import type { MantineSize } from '@mantine/core';
import { Divider, Text } from '@mantine/core';
import type { ComponentProps } from 'react';
import {
  avatarHatOverhang,
  isShowcaseHatShowing,
} from '~/components/Cosmetics/EventDecoration/AvatarHat';
import { UserStats } from '~/components/Profile/UserStats';
import { Username } from '~/components/User/Username';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import {
  decorationFrameOverhang,
  shownDecorationFrame,
} from '~/components/UserAvatar/decoration-frame.util';
import { formatDate } from '~/utils/date-helpers';

// The top of the profile sidebar, shared by ProfileSidebar and the customizer's sidebar preview.

/** A user with only their equipped cosmetics, as the sidebar draws them. */
type SidebarUser = NonNullable<ComponentProps<typeof UserAvatar>['user']>;

/**
 * The sidebar's top padding. It scrolls, so it clips a showcase hat or a large frame reaching
 * above the avatar unless it makes room.
 */
export function sidebarAvatarPaddingTop({
  user,
  avatarSize,
  redesign,
  showEventCosmetics,
}: {
  user: SidebarUser;
  avatarSize: number;
  redesign: boolean;
  showEventCosmetics: boolean;
}) {
  const hatRoom =
    showEventCosmetics && isShowcaseHatShowing(user.showcaseHat)
      ? avatarHatOverhang(user.showcaseHat, avatarSize)
      : 0;
  const frame = redesign ? shownDecorationFrame(user) : undefined;
  const frameRoom = frame ? decorationFrameOverhang(avatarSize, frame) : 0;
  const avatarRoom = Math.max(hatRoom, frameRoom);
  // Redesign: a hat or frame gets just enough room for itself and a hat's drop shadow, never less
  // than the plain padding. Never undefined: dropping the inline padding-top beside a `var()`
  // padding shorthand leaves padding-top at 0, clipping the avatar once the hat goes.
  return !avatarRoom
    ? 'md'
    : redesign
    ? `max(var(--mantine-spacing-md), ${avatarRoom + 4}px)`
    : `calc(var(--mantine-spacing-md) + ${avatarRoom}px)`;
}

export function ProfileSidebarAvatar({
  user,
  avatarSize,
  size,
  withHoverCard = true,
}: {
  user: SidebarUser;
  avatarSize: number;
  size: MantineSize;
  withHoverCard?: boolean;
}) {
  return (
    <UserAvatar
      avatarSize={avatarSize}
      user={user}
      size={size}
      // Oversized radius to make it always a circle
      radius={1000}
      withShowcaseHat
      withHoverCard={withHoverCard}
    />
  );
}

export function ProfileSidebarName({
  user,
}: {
  user: ComponentProps<typeof Username> & { createdAt: Date };
}) {
  return (
    <>
      <Username {...user} size="xl" />
      <Text c="dimmed" size="sm">
        Joined {formatDate(user.createdAt)}
      </Text>
    </>
  );
}

type SidebarStats = {
  followerCountAllTime: number;
  thumbsUpCountAllTime: number;
  downloadCountAllTime: number;
  generationCountAllTime: number;
};

/** The divider, the user's stats when any is non-zero, and the divider after them. */
export function ProfileSidebarStats({
  stats,
  isCurrentUser,
  spacing,
}: {
  stats: SidebarStats | null | undefined;
  isCurrentUser: boolean;
  spacing: MantineSize | number;
}) {
  const showStats = !!stats && Object.values(stats).some((stat) => stat !== 0);
  return (
    <>
      <Divider my={spacing} />
      {showStats && (
        <UserStats
          followers={stats.followerCountAllTime}
          favorites={stats.thumbsUpCountAllTime}
          downloads={stats.downloadCountAllTime}
          generations={stats.generationCountAllTime}
        />
      )}
      {(!isCurrentUser || showStats) && <Divider my={spacing} />}
    </>
  );
}
