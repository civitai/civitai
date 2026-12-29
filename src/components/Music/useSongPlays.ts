import { useMemo } from 'react';
import { useSongListReads } from '~/components/MusicPlayer/useSongListReads';

/** Play counts for a list of songs, by song id; a song the server could not answer for is absent. */
export function useSongListPlays(songIds: number[]) {
  const chunks = useSongListReads('getSongPlays', songIds);
  return useMemo(
    (): Record<number, number> => Object.assign({}, ...chunks.map((data) => data ?? {})),
    [chunks]
  );
}
