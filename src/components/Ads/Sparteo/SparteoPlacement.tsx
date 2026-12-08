import clsx from 'clsx';
import type { CSSProperties } from 'react';
import type { AdFrameProps } from '~/components/Ads/ad-frame';
import { AdFrame } from '~/components/Ads/ad-frame';
import {
  BANNER_SIZES,
  FEED_SIZES,
  SIDE_SIZES,
  SIDE_TALL_SIZES,
  STICKY_FOOTER_SIZES,
} from '~/components/Ads/AdUnit';
import { AdUnitRenderable } from '~/components/Ads/AdUnitRenderable';
import { useIsFrontLayer } from '~/components/Dialog/dialogId';

// Sparteo targets these class names on its side: renaming one stops ads filling there, with no error.
export const SPARTEO_PLACEMENTS = {
  banner: { className: 'civ-p-banner', lutSizes: BANNER_SIZES },
  'side-tall': { className: 'civ-p-side-tall', lutSizes: SIDE_TALL_SIZES },
  side: { className: 'civ-p-side', lutSizes: SIDE_SIZES },
  feed: { className: 'civ-p-feed', sizes: FEED_SIZES },
  'sticky-footer': { className: 'civ-p-sticky-footer', lutSizes: STICKY_FOOTER_SIZES },
} satisfies Record<string, Pick<AdFrameProps, 'sizes' | 'lutSizes'> & { className: string }>;

export type SparteoPlacementName = keyof typeof SPARTEO_PLACEMENTS;

export type SparteoPlacementProps = Omit<AdFrameProps, 'sizes' | 'lutSizes' | 'style'> & {
  /** Overrides the default tint. */
  background?: string;
};

/**
 * An empty box that reserves the placement's height; Sparteo finds it by class and inserts the ad.
 * The tint fills the gap when a smaller ad lands in a larger slot.
 */
export function SparteoPlacement({
  placement,
  className,
  background,
  ...props
}: SparteoPlacementProps & { placement: SparteoPlacementName }) {
  const { className: placementClassName, ...sizes } = SPARTEO_PLACEMENTS[placement];
  // Sparteo rescans the whole page on each `_vars` push, so a covered placement must leave the DOM,
  // not just hide: the key remounts it as a classless box that keeps any height it reserves.
  const front = useIsFrontLayer();
  return (
    <AdUnitRenderable>
      <AdFrame
        key={front ? 'placement' : 'spacer'}
        {...sizes}
        {...props}
        // The placement class stays off the support-us fallback, so the tag never fills it.
        adClassName={clsx(
          'rounded-md bg-[var(--civ-p-bg,theme(colors.gray.1))] dark:bg-[var(--civ-p-bg,theme(colors.dark.6))]',
          front && ['civ-p', placementClassName]
        )}
        className={className}
        style={background ? ({ '--civ-p-bg': background } as CSSProperties) : undefined}
      />
    </AdUnitRenderable>
  );
}
