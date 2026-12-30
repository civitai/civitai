import { useMemo } from 'react';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import type { VersionShowcaseSite } from '~/shared/constants/version-showcase.constants';
import { trpc } from '~/utils/trpc';

/** Read past the songs listed: some drop out after the read. */
export const SHOWCASE_READ = 20;

/** The songs a version's showcase may list without the creator picking them; none until it is known. */
export function useShowcaseFill({
  modelVersionId,
  site,
  songs,
}: {
  modelVersionId: number;
  site: VersionShowcaseSite;
  songs: ImagesInfiniteModel[];
}) {
  const asked = useMemo(() => songs.slice(0, SHOWCASE_READ), [songs]);
  const { data, isLoading } = trpc.versionShowcase.getFillIds.useQuery(
    { modelVersionId, site, imageIds: asked.map((song) => song.id) },
    { enabled: asked.length > 0 }
  );
  const fill = useMemo(() => {
    const allowed = new Set(data);
    return asked.filter((song) => allowed.has(song.id));
  }, [asked, data]);
  return { songs: fill, isLoading };
}
