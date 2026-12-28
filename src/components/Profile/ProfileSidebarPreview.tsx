import { Divider, Stack, useComputedColorScheme } from '@mantine/core';
import { RankBadge } from '~/components/Leaderboard/RankBadge';
import {
  mantineInkVars,
  profileCardInk,
  profileInkVars,
  profileSidebarSurface,
} from '~/components/Profile/profile-card-color';
import {
  ProfileSidebarAvatar,
  ProfileSidebarName,
  sidebarArtTop,
  sidebarAvatarPaddingTop,
} from '~/components/Profile/ProfileSidebarHead';
import { SidebarArtOutlines } from '~/components/Profile/SidebarArtOutlines';
import { SidebarBackgroundLayer } from '~/components/Profile/SidebarBackgroundArt';
import { UserStats } from '~/components/Profile/UserStats';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useShowEventCosmetics } from '~/providers/BrowserSettingsProvider';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { constants } from '~/server/common/constants';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';
import type { UserWithProfile } from '~/types/router';
import { trpc } from '~/utils/trpc';
import { withEquippedCosmetics } from '~/components/Profile/profile-sidebar-preview';

const { sidebarWidth, sidebarArtHeight, sidebarAvatarSize } = constants.profile;
// The real sidebar is a screen tall and fades over all of it; the preview shows only its top.
const fadeHeight = 900;

/**
 * The top of the redesigned desktop sidebar, drawn at its real 320px and zoomed to `width`: the
 * art, avatar and frame, name and stats over the sidebar colour, from the values passed in, so a
 * customizer can show changes that aren't saved yet. Without a user, a blank avatar and name stand
 * in. `outlines` marks the art's box, which its fade otherwise hides, and the picture on it.
 */
export function ProfileSidebarPreview({
  user,
  background,
  sidebarColor,
  width,
  outlines,
}: {
  /** With only the cosmetics to show equipped. */
  user: NonNullable<UserWithProfile> | null;
  background: SidebarBackgroundCosmetic['data'] | null;
  sidebarColor: string | null;
  width: number;
  outlines?: boolean;
}) {
  const scheme = useComputedColorScheme('dark');
  const showEventCosmetics = useShowEventCosmetics();
  const ink = profileCardInk(sidebarColor, 100, scheme);
  const stats = user?.stats;
  const showStats = !!stats && Object.values(stats).some((stat) => stat !== 0);

  const roomInput = user
    ? { user, avatarSize: sidebarAvatarSize, redesign: true, showEventCosmetics }
    : null;
  const artTop = roomInput ? sidebarArtTop(roomInput) : 0;

  return (
    <div
      aria-hidden
      data-testid="profile-sidebar-preview"
      className="pointer-events-none shrink-0 select-none overflow-hidden rounded-md ring-1 ring-gray-3 dark:ring-dark-4"
      style={{ width }}
    >
      <Stack
        className="relative isolate"
        gap="md"
        p="md"
        pt={roomInput ? sidebarAvatarPaddingTop(roomInput) : 'md'}
        style={{
          width: sidebarWidth,
          zoom: width / sidebarWidth,
          ...(ink && { ...profileInkVars(ink), ...mantineInkVars }),
        }}
      >
        <div
          className="absolute inset-x-0 top-0 -z-20"
          style={{
            height: fadeHeight,
            background: profileSidebarSurface(sidebarColor, scheme),
          }}
        />
        {background?.url && <SidebarBackgroundLayer data={background} top={artTop} />}
        {outlines && (
          <SidebarArtOutlines
            className="absolute inset-x-0 z-10"
            style={{ top: artTop, height: sidebarArtHeight }}
          />
        )}
        {user ? (
          <Stack gap="md" align="center">
            <ProfileSidebarAvatar
              user={user}
              avatarSize={sidebarAvatarSize}
              size="xl"
              withHoverCard={false}
            />
            <RankBadge rank={user.rank} size="xl" withTitle />
            <Stack gap={0} align="center" maw="100%" ta="center">
              <ProfileSidebarName user={user} />
            </Stack>
          </Stack>
        ) : (
          <Stack gap="md" align="center" data-testid="profile-sidebar-preview-placeholder">
            <div
              className="aspect-square rounded-full bg-gray-4 dark:bg-dark-3"
              style={{ width: sidebarAvatarSize }}
            />
            <Stack gap={8} align="center" w="100%">
              <div className="h-6 w-1/2 rounded bg-gray-4 dark:bg-dark-3" />
              <div className="h-4 w-1/3 rounded bg-gray-3 dark:bg-dark-4" />
            </Stack>
          </Stack>
        )}
        <Divider my="md" />
        {showStats && (
          <UserStats
            followers={stats.followerCountAllTime}
            favorites={stats.thumbsUpCountAllTime}
            downloads={stats.downloadCountAllTime}
            generations={stats.generationCountAllTime}
          />
        )}
      </Stack>
    </div>
  );
}

/**
 * A sidebar background on the signed-in viewer's own sidebar: their avatar, equipped frame and
 * sidebar colour, as their profile draws them, from the same cached queries the profile page uses.
 */
export function ViewerProfileSidebarPreview({
  background,
  width,
  outlines,
}: {
  background: SidebarBackgroundCosmetic['data'];
  width: number;
  outlines?: boolean;
}) {
  const currentUser = useCurrentUser();
  const browsingLevel = useBrowsingLevelDebounced();
  // The sidebar colour is a redesign setting, read from a redesign-only procedure.
  const redesign = !!useOptionalFeatureFlags()?.profileRedesign;
  const { data: user } = trpc.userProfile.get.useQuery(
    { username: currentUser?.username ?? '' },
    { enabled: !!currentUser?.username }
  );
  const { data: customization } = trpc.userProfile.customization.useQuery(
    { userId: currentUser?.id ?? 0, browsingLevel },
    { enabled: !!currentUser && redesign }
  );
  const viewer = currentUser && user ? user : null;

  return (
    <ProfileSidebarPreview
      user={viewer && withEquippedCosmetics(viewer)}
      background={background}
      sidebarColor={(viewer && customization?.pageTheme?.sidebar?.color) ?? null}
      width={width}
      outlines={outlines}
    />
  );
}
