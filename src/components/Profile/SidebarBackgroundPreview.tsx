import { Stack } from '@mantine/core';
import {
  SidebarBackgroundArt,
  sidebarHeaderArtClassName,
} from '~/components/Profile/SidebarBackgroundArt';
import { Username } from '~/components/User/Username';
import { UserAvatarBase } from '~/components/UserAvatar/UserAvatarBase';
import { constants } from '~/server/common/constants';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';
import type { UserWithCosmetics } from '~/server/selectors/user.selector';

/**
 * The top of a profile sidebar, wearing a `SidebarBackground` cosmetic: the viewer's own avatar and
 * name over the art, so a buyer sees it as it will sit on their profile. Anonymous viewers get a
 * blank avatar and name.
 */
export function SidebarBackgroundPreview({
  data,
  user,
}: {
  data: SidebarBackgroundCosmetic['data'];
  user?: Partial<UserWithCosmetics> | null;
}) {
  return (
    <div
      data-testid="sidebar-background-preview"
      // Same base as the profile's sidebar column (ProfileLayout2), so the fade reads as it does there.
      className="relative isolate w-full overflow-hidden rounded-md border border-solid border-gray-3 bg-gray-0 dark:border-dark-4 dark:[background:linear-gradient(180deg,rgba(0,0,0,0),rgba(0,0,0,.45)),rgb(28_29_32)]"
      style={{ maxWidth: constants.profile.sidebarWidth }}
    >
      <SidebarBackgroundArt data={data} className={sidebarHeaderArtClassName} />
      <Stack gap="md" align="center" p="md" pb="xl">
        {user?.username ? (
          <>
            <UserAvatarBase avatarSize={144} user={user} size="xl" radius={1000} />
            <Username {...user} size="xl" />
          </>
        ) : (
          <>
            <div className="size-36 rounded-full bg-gray-3 dark:bg-dark-4" />
            <div className="h-6 w-1/2 rounded-full bg-gray-3 dark:bg-dark-4" />
          </>
        )}
        <Stack gap={6} w="100%" align="center">
          <div className="h-2 w-5/6 rounded-full bg-gray-3 dark:bg-dark-4" />
          <div className="h-2 w-2/3 rounded-full bg-gray-3 dark:bg-dark-4" />
        </Stack>
        <Stack gap="xs" w="100%">
          <div className="h-9 rounded-full bg-gray-3 dark:bg-dark-4" />
          <div className="h-9 rounded-full bg-gray-3 dark:bg-dark-4" />
        </Stack>
      </Stack>
    </div>
  );
}
