import type { ComponentProps } from 'react';
import { CoverGuard } from '~/components/Music/CoverGuard';
import { useFeedSongCoverState } from '~/components/Music/FeedSongList';

/** `CoverGuard` for a song in a feed, over the cover `SongCardArt` draws. */
export function SongCoverGuard({
  songId,
  ...guard
}: { songId: number } & Omit<ComponentProps<typeof CoverGuard>, 'cover'>) {
  const { cover } = useFeedSongCoverState(songId);
  return <CoverGuard cover={cover} {...guard} />;
}
