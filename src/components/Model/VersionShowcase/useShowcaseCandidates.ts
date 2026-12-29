import { useMemo } from 'react';
import { useGalleryHiddenFilter } from '~/components/Image/AsPosts/useGalleryHiddenFilter';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useQueryImages } from '~/components/Image/image.utils';
import { useShowcaseFill } from '~/components/Model/TrackShowcase/useShowcaseFill';
import { ImageSort } from '~/server/common/enums';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import {
  SHOWCASE_VISUAL_TYPES,
  type VersionShowcaseSite,
} from '~/shared/constants/version-showcase.constants';
import { Flags } from '~/shared/utils/flags';
import { MediaType, MetricTimeframe } from '~/shared/utils/prisma/enums';
import type { EditorData, ShowcaseKind } from './version-showcase.utils';

const TYPES: Record<ShowcaseKind, MediaType[]> = {
  audio: [MediaType.audio],
  visuals: SHOWCASE_VISUAL_TYPES,
};

/** Other creators' items of one kind made with the version, most-reacted first. A save can still refuse one. */
export function useShowcaseCandidates({
  data,
  site,
  kind,
}: {
  data: EditorData;
  site: VersionShowcaseSite;
  kind: ShowcaseKind;
}) {
  const { modelId, modelVersionId, modelUserId } = data;
  const viewerLevel = useBrowsingLevelDebounced();
  const {
    isHidden,
    galleryLevel,
    isReady,
    isLoading: loadingGallery,
  } = useGalleryHiddenFilter({ modelId, modelVersionId });
  const siteLevel =
    site === 'com' ? Flags.intersection(viewerLevel, sfwBrowsingLevelsFlag) : viewerLevel;
  const browsingLevel = galleryLevel ? Flags.intersection(siteLevel, galleryLevel) : siteLevel;

  const query = useQueryImages(
    {
      modelVersionId,
      types: TYPES[kind],
      period: MetricTimeframe.AllTime,
      sort: ImageSort.MostReactions,
      limit: 30,
      include: ['profilePictures'],
      withMeta: false,
      browsingLevel,
    },
    { enabled: isReady && browsingLevel > 0 }
  );

  const candidates = useMemo(() => {
    const removed = new Set(data.removedByAuthors.map((row) => row.imageId));
    return (query.images as ImagesInfiniteModel[]).filter(
      (image) => image.user.id !== modelUserId && !removed.has(image.id) && !isHidden(image)
    );
  }, [query.images, data, modelUserId, isHidden]);

  const { songs: fill } = useShowcaseFill({
    modelVersionId,
    site,
    songs: kind === 'audio' ? candidates : [],
  });

  return {
    candidates,
    /** The songs the page adds after the picks. */
    fill,
    isLoading: loadingGallery || query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: query.fetchNextPage,
  };
}
