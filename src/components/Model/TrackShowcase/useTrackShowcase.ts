import { useMemo } from 'react';
import { useGalleryHiddenFilter } from '~/components/Image/AsPosts/useGalleryHiddenFilter';
import { SHOWCASE_READ, useShowcaseFill } from '~/components/Model/TrackShowcase/useShowcaseFill';
import { useSongList } from '~/components/Music/useSongList';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { ImageSort } from '~/server/common/enums';
import { SHOWCASE_SONGS } from '~/shared/constants/version-showcase.constants';
import { Flags } from '~/shared/utils/flags';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';

/** The creator's showcase songs in their order, then the most-reacted songs made with the version. */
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
    isReady,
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
    { enabled: isReady && galleryLevel > 0 }
  );

  const rest = useMemo(() => {
    const first = new Set(showcase.songs.map((song) => song.id));
    return top.songs.filter((song) => !first.has(song.id) && !isHidden(song));
  }, [showcase.songs, top.songs, isHidden]);
  const { canViewNsfw } = useFeatureFlags();
  const fill = useShowcaseFill({
    modelVersionId,
    site: canViewNsfw ? 'red' : 'com',
    songs: showcase.isLoading ? [] : rest,
  });

  return {
    songs: [...showcase.songs, ...fill.songs].slice(0, SHOWCASE_SONGS),
    /** This viewer is shown songs the creator added or picked, not only filled-in ones. */
    hasCreatorSongs: showcase.songs.length > 0,
    isLoading: loadingSettings || showcase.isLoading || top.isLoading || fill.isLoading,
  };
}
