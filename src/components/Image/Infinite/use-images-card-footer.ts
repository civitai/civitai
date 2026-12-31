import {
  adjustImagesCardHeight,
  getImagesCardFooterHeight,
  isImagesCardFooterOneRow,
} from '~/components/Image/Infinite/images-card-footer';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

export function useImagesCardFooter(width?: number) {
  const { imageCardReactionSummary: reactionSummary } = useFeatureFlags();
  return {
    reactionSummary,
    oneRow: isImagesCardFooterOneRow(width, reactionSummary),
    height: getImagesCardFooterHeight(width, reactionSummary),
  };
}

/**
 * Reads the same flags as `useImagesCardFooter`: the masonry reserves this height, the card draws
 * that footer.
 */
export function useAdjustImagesCardHeight() {
  const { imageCardReactionSummary: reactionSummary } = useFeatureFlags();
  return (args: { height: number; width: number }, customCard?: boolean) =>
    adjustImagesCardHeight(args, { customCard, reactionSummary });
}
