import clsx from 'clsx';
import type { ComponentProps } from 'react';
import { useFeedSongCoverState } from '~/components/Music/FeedSongList';
import { SongArt } from '~/components/MusicPlayer/MusicPlayerParts';

/** ImageGuard2's label over a blurred item, naming a song as one. */
export function guardLabelFor(type: string) {
  return type === 'audio' ? 'This song is rated' : undefined;
}

/**
 * A song's art on a card (the /music cards, and cards built for images): its cover, or the default
 * song art once the read says it has none. A blurred song, or one whose cover is still being read, shows a plain tile: the guard's
 * overlay sits on a blurred one, and a cover read in flight may still find one.
 */
export function SongCardArt({
  songId,
  showCover,
  ...art
}: {
  songId: number;
  /** ImageGuard2's `safe`, which is `undefined` (not false) for a blurred item: no default here. */
  showCover: boolean;
} & Omit<ComponentProps<typeof SongArt>, 'url'>) {
  const { cover, loading } = useFeedSongCoverState(songId);
  if (!showCover || loading)
    return (
      <div
        data-testid="song-cover-tile"
        className={clsx(
          'shrink-0 bg-gray-2 dark:bg-dark-5',
          showCover && 'motion-safe:animate-pulse',
          art.className
        )}
      />
    );
  return <SongArt url={cover?.url} {...art} />;
}
