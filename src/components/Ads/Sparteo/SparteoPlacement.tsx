import clsx from 'clsx';
import type { AdFrameProps } from '~/components/Ads/ad-frame';
import { AdFrame } from '~/components/Ads/ad-frame';
import { BANNER_SIZES, FEED_SIZES, SIDE_SIZES, SIDE_TALL_SIZES } from '~/components/Ads/AdUnit';
import { AdUnitRenderable } from '~/components/Ads/AdUnitRenderable';

// Sparteo targets these class names on its side: renaming one stops ads filling there, with no error.
export const SPARTEO_PLACEMENTS = {
  banner: { className: 'civ-p-banner', lutSizes: BANNER_SIZES },
  'side-tall': { className: 'civ-p-side-tall', lutSizes: SIDE_TALL_SIZES },
  side: { className: 'civ-p-side', lutSizes: SIDE_SIZES },
  feed: { className: 'civ-p-feed', sizes: FEED_SIZES },
} satisfies Record<string, Pick<AdFrameProps, 'sizes' | 'lutSizes'> & { className: string }>;

export type SparteoPlacementName = keyof typeof SPARTEO_PLACEMENTS;

/** An empty box that reserves the placement's height; Sparteo finds it by class and inserts the ad. */
export function SparteoPlacement({
  placement,
  className,
  ...props
}: Omit<AdFrameProps, 'sizes' | 'lutSizes'> & { placement: SparteoPlacementName }) {
  const { className: placementClassName, ...sizes } = SPARTEO_PLACEMENTS[placement];
  return (
    <AdUnitRenderable>
      <AdFrame {...sizes} {...props} className={clsx('civ-p', placementClassName, className)} />
    </AdUnitRenderable>
  );
}
