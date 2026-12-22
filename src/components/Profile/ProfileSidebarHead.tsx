import type { MantineSize } from '@mantine/core';
import { Text } from '@mantine/core';
import type { ComponentProps } from 'react';
import {
  avatarHatOverhang,
  isShowcaseHatShowing,
} from '~/components/Cosmetics/EventDecoration/AvatarHat';
import { Username } from '~/components/User/Username';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import {
  decorationFrameOverhang,
  shownDecorationFrame,
} from '~/components/UserAvatar/decoration-frame.util';
import { constants } from '~/server/common/constants';
import { ProfileJoinedDate } from '~/components/Profile/ProfileJoinedDate';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';

// The top of the profile sidebar, shared by ProfileSidebar and the customizer's sidebar preview.

/** A user with only their equipped cosmetics, as the sidebar draws them. */
type SidebarUser = NonNullable<ComponentProps<typeof UserAvatar>['user']>;

type AvatarRoomInput = {
  user: SidebarUser;
  avatarSize: number;
  redesign: boolean;
  showEventCosmetics: boolean;
};

/** How far a showcase hat or (redesign only) a large frame reaches above the avatar, in px. */
export function sidebarAvatarRoom({
  user,
  avatarSize,
  redesign,
  showEventCosmetics,
}: AvatarRoomInput) {
  const hatRoom =
    showEventCosmetics && isShowcaseHatShowing(user.showcaseHat)
      ? avatarHatOverhang(user.showcaseHat, avatarSize)
      : 0;
  const frame = redesign ? shownDecorationFrame(user) : undefined;
  const frameRoom = frame ? decorationFrameOverhang(avatarSize, frame) : 0;
  return Math.max(hatRoom, frameRoom);
}

/**
 * How far down the sidebar art starts: by exactly what a hat or frame adds to the padding above the
 * picture, so the picture's centre stays on the same point of the art. `baseTop` is the padding
 * above the picture with neither.
 */
export function sidebarArtTop(
  input: AvatarRoomInput,
  baseTop: number = constants.profile.sidebarAvatarTop
) {
  const avatarRoom = sidebarAvatarRoom(input);
  return avatarRoom ? Math.max(0, avatarRoom + 4 - baseTop) : 0;
}

/**
 * The sidebar's top padding. It scrolls, so it clips a showcase hat or a large frame reaching
 * above the avatar unless it makes room.
 */
export function sidebarAvatarPaddingTop(input: AvatarRoomInput) {
  const { redesign } = input;
  const avatarRoom = sidebarAvatarRoom(input);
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
  modPictureLink = false,
}: {
  user: SidebarUser;
  avatarSize: number;
  size: MantineSize;
  withHoverCard?: boolean;
  /** Moderators open the profile picture in image detail from it. */
  modPictureLink?: boolean;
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
      modPictureLink={modPictureLink}
      priority
    />
  );
}

export function ProfileSidebarName({
  user,
}: {
  user: ComponentProps<typeof Username> & { createdAt: Date };
}) {
  const hydrationSafe = !!useOptionalFeatureFlags()?.profileJoinedDateHydrationSafe;
  return (
    <>
      <Username {...user} size="xl" />
      <Text c="dimmed" size="sm">
        Joined <ProfileJoinedDate createdAt={user.createdAt} hydrationSafe={hydrationSafe} />
      </Text>
    </>
  );
}
