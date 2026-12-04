import type { ImageV2Stats } from '~/server/selectors/imagev2.selector';
import { trpc } from '~/utils/trpc';

type FillableStats = { statsUnknown?: boolean };

type StatsQuery = (
  input: { id: number },
  opts: { enabled: boolean; retry: false }
) => { data?: ImageV2Stats | null };

const useImageStatsQuery: StatsQuery = (input, opts) => trpc.image.getStats.useQuery(input, opts);

/**
 * `stats`, with the counts the server could not read in time (`statsUnknown`) fetched from
 * `image.getStats` and filled in. Known stats are returned as they are and fetch nothing.
 */
export function useImageStatsFillIn<S extends FillableStats>(
  imageId: number,
  stats: S | null | undefined,
  useStatsQuery: StatsQuery = useImageStatsQuery
): S | null | undefined {
  const unknown = !!stats?.statsUnknown;
  const { data } = useStatsQuery({ id: imageId }, { enabled: unknown, retry: false });
  if (!unknown || !data || data.statsUnknown) return stats;
  return { ...stats, ...data };
}
