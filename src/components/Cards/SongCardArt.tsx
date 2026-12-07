import type { ComponentProps } from 'react';
import { useFeedSongCover } from '~/components/Music/FeedSongList';
import { SongArt } from '~/components/MusicPlayer/MusicPlayerParts';

/** A song on a card built for images: its cover, or the default song art. */
export function SongCardArt({
  songId,
  showCover,
  ...art
}: {
  songId: number;
  /** ImageGuard2's `safe`, which is `undefined` (not false) for a blurred item: no default here. */
  showCover: boolean;
} & Omit<ComponentProps<typeof SongArt>, 'url'>) {
  const cover = useFeedSongCover(songId);
  return <SongArt url={showCover ? cover?.url : undefined} {...art} />;
}
