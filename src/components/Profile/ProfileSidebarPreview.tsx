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
  sidebarAvatarPaddingTop,
} from '~/components/Profile/ProfileSidebarHead';
import { SidebarBackgroundLayer } from '~/components/Profile/SidebarBackgroundArt';
import { UserStats } from '~/components/Profile/UserStats';
import { useShowEventCosmetics } from '~/providers/BrowserSettingsProvider';
import { constants } from '~/server/common/constants';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';
import type { UserWithProfile } from '~/types/router';

const { sidebarWidth, sidebarAvatarSize } = constants.profile;
// The real sidebar is a screen tall and fades over all of it; the preview shows only its top.
const fadeHeight = 900;

/**
 * The top of the redesigned desktop sidebar, drawn at its real 320px and zoomed to `width`: the
 * art, avatar and frame, name and stats over the sidebar colour, from the values passed in, so a
 * customizer can show changes that aren't saved yet.
 */
export function ProfileSidebarPreview({
  user,
  background,
  sidebarColor,
  width,
}: {
  /** With only the cosmetics to show equipped. */
  user: NonNullable<UserWithProfile>;
  background: SidebarBackgroundCosmetic['data'] | null;
  sidebarColor: string | null;
  width: number;
}) {
  const scheme = useComputedColorScheme('dark');
  const showEventCosmetics = useShowEventCosmetics();
  const ink = profileCardInk(sidebarColor, 100, scheme);
  const { stats } = user;
  const showStats = !!stats && Object.values(stats).some((stat) => stat !== 0);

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
        pt={sidebarAvatarPaddingTop({
          user,
          avatarSize: sidebarAvatarSize,
          redesign: true,
          showEventCosmetics,
        })}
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
        {background?.url && <SidebarBackgroundLayer data={background} />}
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
