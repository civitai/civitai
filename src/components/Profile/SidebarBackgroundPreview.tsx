import { Stack, Switch, Text } from '@mantine/core';
import { useState } from 'react';
import { SidebarArtOutlines, sidebarAvatarSpot } from '~/components/Profile/SidebarArtOutlines';
import { SidebarBackgroundArt } from '~/components/Profile/SidebarBackgroundArt';
import { constants } from '~/server/common/constants';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';

const { sidebarWidth, sidebarArtHeight, sidebarAvatarSize } = constants.profile;

/**
 * A `SidebarBackground` cosmetic drawn to the desktop sidebar's proportions, with an optional guide
 * marking where the profile picture covers the art. Passing `outlines` hands the guide to the caller's
 * own toggle: it then outlines the art box and the picture, and drops the switch.
 */
export function SidebarBackgroundPreview({
  data,
  outlines,
}: {
  data: SidebarBackgroundCosmetic['data'];
  outlines?: boolean;
}) {
  const [showAvatarGuide, setShowAvatarGuide] = useState(true);
  if (!data.url) return null;
  const controlled = outlines !== undefined;

  return (
    <Stack gap="xs" w="100%" maw={sidebarWidth} mx="auto">
      <div
        className="relative w-full overflow-hidden rounded-md bg-gray-0 dark:bg-dark-6"
        style={{ aspectRatio: `${sidebarWidth} / ${sidebarArtHeight}` }}
      >
        <SidebarBackgroundArt data={data} className="absolute inset-0" />
        {controlled
          ? outlines && <SidebarArtOutlines className="absolute inset-0" />
          : showAvatarGuide && (
              <div
                data-testid="sidebar-avatar-guide"
                className="absolute left-1/2 aspect-square -translate-x-1/2 rounded-full border-2 border-dashed border-white bg-black/30 shadow-[0_0_0_1px_rgba(0,0,0,0.4)]"
                style={sidebarAvatarSpot}
              />
            )}
      </div>
      {!controlled && (
        <Switch
          size="xs"
          label="Show profile picture size"
          checked={showAvatarGuide}
          onChange={(event) => setShowAvatarGuide(event.currentTarget.checked)}
        />
      )}
      {(controlled ? outlines : showAvatarGuide) && (
        <Text size="xs" c="dimmed">
          The dashed circle is the profile picture: {sidebarAvatarSize}px on the {sidebarWidth}×
          {sidebarArtHeight}px sidebar art. A showcase hat or large frame moves the picture and the
          art down together, so it stays in this spot on the art.
        </Text>
      )}
    </Stack>
  );
}
