import { useMemo } from 'react';
import { useGalleryHiddenFilter } from '~/components/Image/AsPosts/useGalleryHiddenFilter';
import { useSongList } from '~/components/Music/useSongList';
import { ImageSort } from '~/server/common/enums';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { SHOWCASE_SONGS } from '~/shared/constants/version-showcase.constants';
import { Flags } from '~/shared/utils/flags';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';

// Read past the ones shown: songs the creator or the viewer hides drop out after the read.
const SHOWCASE_READ = 20;

/**
 * The creator's showcase songs in their order, then the most-reacted songs made with the version.
 * A song the creator hid from the gallery is left out of the second part.
 */
export function useTrackShowcase({
  modelId,
  modelVersionId,
  modelUserId,
  browsingLevel,
}: {
  modelId: number;
  modelVersionId: number;
  modelUserId: number;
  browsingLevel: number;
}) {
  const {
    isHidden,
    galleryLevel: storedLevel,
    isLoading: loadingSettings,
  } = useGalleryHiddenFilter({ modelId, modelVersionId });
  const galleryLevel = storedLevel ? Flags.intersection(browsingLevel, storedLevel) : browsingLevel;

  const base = { modelVersionId, period: MetricTimeframe.AllTime, sort: ImageSort.MostReactions };
  const showcase = useSongList({
    ...base,
    browsingLevel,
    prioritizedUserIds: [modelUserId],
    limit: SHOWCASE_READ,
  });
  const top = useSongList(
    { ...base, browsingLevel: galleryLevel, limit: SHOWCASE_READ },
    { enabled: !loadingSettings && galleryLevel > 0 }
  );

  const songs = useMemo(() => {
    const first = new Set(showcase.songs.map((song) => song.id));
    // The creator's own gallery song that the showcase left out is one they took out of it.
    const takenOut = (song: ImagesInfiniteModel) =>
      song.user.id === modelUserId && song.modelVersionId === modelVersionId;
    const rest = top.songs.filter(
      (song) => !first.has(song.id) && !takenOut(song) && !isHidden(song)
    );
    return [...showcase.songs, ...rest].slice(0, SHOWCASE_SONGS);
  }, [showcase.songs, top.songs, isHidden, modelUserId, modelVersionId]);

  return { songs, isLoading: loadingSettings || showcase.isLoading || top.isLoading };
}
