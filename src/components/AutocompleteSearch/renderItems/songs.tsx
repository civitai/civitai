import React, { forwardRef } from 'react';
import type { ComboboxItem } from '@mantine/core';
import { Group, Stack, Text } from '@mantine/core';
import { ViewMoreItem } from '~/components/AutocompleteSearch/renderItems/common';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { SongArt } from '~/components/MusicPlayer/MusicPlayerParts';
import type { SearchIndexDataMap } from '~/components/Search/search.utils2';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import { formatPlaybackTime } from '~/utils/audio-player';

const ART_SIZE = 48;

export const SongsSearchItem = forwardRef<
  HTMLDivElement,
  ComboboxItem & { hit: SearchIndexDataMap['songs'][number] }
>(({ value, hit, ...props }, ref) => {
  if (!hit) return <ViewMoreItem ref={ref} value={value} {...props} />;

  const { title, user, duration, cover } = hit;

  return (
    <Group ref={ref} {...props} key={hit.id} gap="md" wrap="nowrap">
      {cover && !getIsSafeBrowsingLevel(cover.nsfwLevel) ? (
        <div
          data-testid="song-cover-blurred"
          className="relative size-12 shrink-0 overflow-hidden rounded-md bg-gray-2 dark:bg-dark-5"
        >
          {/* The cover is cropped square, so the hash is drawn square too. */}
          <MediaHash id={cover.id} hash={cover.hash} width={ART_SIZE} height={ART_SIZE} />
        </div>
      ) : (
        <SongArt
          url={cover?.url}
          width={ART_SIZE}
          iconSize={20}
          gradient
          className="size-12 rounded-md"
        />
      )}
      <Stack gap={0} className="min-w-0 flex-1">
        <Text size="sm" fw={600} lineClamp={1}>
          {title || UNTITLED_SONG}
        </Text>
        <Text size="xs" c="dimmed" lineClamp={1}>
          {[user.username, duration ? formatPlaybackTime(duration) : undefined]
            .filter(Boolean)
            .join(' · ')}
        </Text>
      </Stack>
    </Group>
  );
});

SongsSearchItem.displayName = 'SongsSearchItem';
