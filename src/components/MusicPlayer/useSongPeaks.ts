import type { RefObject } from 'react';
import { useAudioPeaks } from '~/components/Audio/useAudioPeaks';
import { SONG_WAVEFORM_PEAKS } from '~/shared/constants/song-waveform.constants';
import { trpc } from '~/utils/trpc';

/**
 * A song's waveform: the peaks stored for it, else decoded from `url` once `enabled` allows. The
 * stored ones are small, so they load as soon as the waveform comes near the viewport.
 */
export function useSongPeaks(
  songId: number,
  url: string,
  containerRef: RefObject<HTMLElement | null>,
  { enabled = true }: { enabled?: boolean } = {}
) {
  const utils = trpc.useUtils();
  return useAudioPeaks(url, SONG_WAVEFORM_PEAKS, containerRef, {
    enabled,
    loadStored: () => utils.image.getSongPeaks.fetch({ id: songId }, { staleTime: Infinity }),
  });
}
