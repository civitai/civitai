import type { ReactionMetrics } from '~/components/Reaction/Reactions';
import type { ImageV2Stats } from '~/server/selectors/imagev2.selector';

export type ImageReactionStats = Partial<
  Pick<
    ImageV2Stats,
    | 'likeCountAllTime'
    | 'dislikeCountAllTime'
    | 'heartCountAllTime'
    | 'laughCountAllTime'
    | 'cryCountAllTime'
    | 'tippedAmountCountAllTime'
  >
>;

/**
 * An image's `stats` as the counts `<Reactions>` and `<Metrics initial>` draw, the Buzz tip total
 * included.
 */
export function imageStatsToReactionMetrics(
  stats: ImageReactionStats | null | undefined
): Required<ReactionMetrics> {
  return {
    likeCount: stats?.likeCountAllTime ?? 0,
    dislikeCount: stats?.dislikeCountAllTime ?? 0,
    heartCount: stats?.heartCountAllTime ?? 0,
    laughCount: stats?.laughCountAllTime ?? 0,
    cryCount: stats?.cryCountAllTime ?? 0,
    tippedAmountCount: stats?.tippedAmountCountAllTime ?? 0,
  };
}

/** Every reaction an image has received: the total a song card shows, as post cards do. */
export function totalReactionCount(stats: ImageReactionStats | null | undefined) {
  return (
    (stats?.likeCountAllTime ?? 0) +
    (stats?.heartCountAllTime ?? 0) +
    (stats?.laughCountAllTime ?? 0) +
    (stats?.cryCountAllTime ?? 0)
  );
}
