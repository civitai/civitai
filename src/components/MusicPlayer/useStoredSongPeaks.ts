import { trpc } from '~/utils/trpc';

/** Reads a song's stored waveform peaks (`image.getSongPeaks`), for `useAudioPeaks`'s `loadStored`. */
export function useStoredSongPeaks(songId: number) {
  const utils = trpc.useUtils();
  return () => utils.image.getSongPeaks.fetch({ id: songId }, { staleTime: Infinity });
}
