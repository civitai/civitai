import { Stack, Switch, Text } from '@mantine/core';
import { useState } from 'react';
import { SidebarBackgroundArt } from '~/components/Profile/SidebarBackgroundArt';
import { constants } from '~/server/common/constants';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';

const { sidebarWidth, sidebarArtHeight, sidebarAvatarSize, sidebarAvatarTop } = constants.profile;
const percentOfWidth = (px: number) => `${(px / sidebarWidth) * 100}%`;

/**
 * A `SidebarBackground` cosmetic drawn to the desktop sidebar's proportions, with an optional guide
 * marking where the profile picture covers the art.
 */
export function SidebarBackgroundPreview({ data }: { data: SidebarBackgroundCosmetic['data'] }) {
  const [showAvatarGuide, setShowAvatarGuide] = useState(true);
  if (!data.url) return null;

  return (
    <Stack gap="xs" w="100%" maw={sidebarWidth} mx="auto">
      <div
        className="relative w-full overflow-hidden rounded-md bg-gray-0 dark:bg-dark-6"
        style={{ aspectRatio: `${sidebarWidth} / ${sidebarArtHeight}` }}
      >
        <SidebarBackgroundArt data={data} className="absolute inset-0" />
        {showAvatarGuide && (
          <div
            data-testid="sidebar-avatar-guide"
            className="absolute left-1/2 aspect-square -translate-x-1/2 rounded-full border-2 border-dashed border-white bg-black/30 shadow-[0_0_0_1px_rgba(0,0,0,0.4)]"
            style={{
              top: `${(sidebarAvatarTop / sidebarArtHeight) * 100}%`,
              width: percentOfWidth(sidebarAvatarSize),
            }}
          />
        )}
      </div>
      <Switch
        size="xs"
        label="Show profile picture size"
        checked={showAvatarGuide}
        onChange={(event) => setShowAvatarGuide(event.currentTarget.checked)}
      />
      {showAvatarGuide && (
        <Text size="xs" c="dimmed">
          The dashed circle is the profile picture: {sidebarAvatarSize}px on the {sidebarWidth}×
          {sidebarArtHeight}px sidebar art. A showcase hat or large frame moves the picture and the
          art down together, so it stays in this spot on the art.
        </Text>
      )}
    </Stack>
  );
}
