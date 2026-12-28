import clsx from 'clsx';
import type { CSSProperties, ReactNode } from 'react';
import { useCallback, useId, useMemo } from 'react';
import { useAdsContext } from '~/components/Ads/AdsProvider';
import { SupportUs } from '~/components/Ads/SupportUs';
import {
  useContainerContext,
  useContainerProviderStore,
} from '~/components/ContainerProvider/ContainerProvider';

export type AdSize = [width: number, height: number];
type ContainerSize = [minWidth?: number, maxWidth?: number];
export type AdSizeLUT = [containerSize: ContainerSize, adSizes: AdSize[]];

export type AdFrameProps = {
  sizes?: AdSize[] | null;
  lutSizes?: AdSizeLUT[];
  maxHeight?: number;
  maxWidth?: number;
  preserveLayout?: boolean;
  /** Sizes the box to its ad, capped at the widest its container width allows (`lutSizes` only), centered. */
  fitWidth?: boolean;
  className?: string;
  style?: CSSProperties;
};

/**
 * The box an ad sits in on both domains: the height it reserves and the support-us fallback when ads
 * are blocked. `children` gets the sizes that fit, once they are known.
 */
export function AdFrame({
  sizes,
  lutSizes,
  maxHeight,
  maxWidth,
  preserveLayout = true,
  fitWidth = false,
  className,
  adClassName,
  style,
  children,
}: AdFrameProps & {
  /** Classes for the ad box only. `className` also styles the support-us fallback. */
  adClassName?: string;
  children?: (adSizes: AdSize[] | null | undefined) => ReactNode;
}) {
  const { adsBlocked } = useAdsContext();
  const adSizes = useAdSizes({ sizes, lutSizes, maxHeight, maxWidth });

  if (adSizes && !adSizes.length) return null;

  // Blocked: render the support-us element outside the ad container, so cosmetic filters that strip
  // ad slots miss it.
  if (adsBlocked) {
    if (!adSizes?.length) return null;
    return (
      <SupportUs
        className={clsx('flex justify-center', className)}
        maxWidth={Math.max(...adSizes.map(([w]) => w))}
        maxHeight={Math.max(...adSizes.map(([, h]) => h))}
      />
    );
  }

  const content = children?.(adSizes);

  const frameClassName = clsx(
    'relative box-content flex flex-col items-center justify-center gap-2',
    adClassName,
    className
  );

  if (lutSizes) {
    return (
      <AdunitLutStyles
        lutSizes={lutSizes}
        maxHeight={maxHeight}
        maxWidth={maxWidth}
        className={frameClassName}
        style={style}
        preserveLayout={preserveLayout}
        fitWidth={fitWidth}
      >
        {content}
      </AdunitLutStyles>
    );
  }
  if (!sizes) return null;
  return (
    <div
      className={frameClassName}
      style={
        preserveLayout
          ? { ...style, minHeight: getMaxHeight(sizes, { maxHeight, maxWidth }) }
          : style
      }
    >
      {content}
    </div>
  );
}

export function getMaxHeight(sizes: AdSize[], args?: { maxHeight?: number; maxWidth?: number }) {
  const { maxHeight, maxWidth } = args ?? {};
  const filteredSizes = maxWidth ? sizes.filter(([w]) => w <= maxWidth) : sizes;
  const height = Math.max(...filteredSizes.map(([_, height]) => Math.max(height)));
  return maxHeight ? Math.min(maxHeight, height) : height;
}

function useAdSizes({
  sizes,
  lutSizes,
  maxHeight,
  maxWidth,
}: {
  sizes?: AdSize[] | null;
  lutSizes?: AdSizeLUT[];
  maxHeight?: number;
  maxWidth?: number;
}) {
  const { containerName } = useContainerContext();
  // The container's tier rather than its width, so an ad re-renders only when its size step
  // changes. Unmeasured (server render, hydration) until the container reports a width.
  const tier = useContainerProviderStore(
    useCallback(
      (state) => {
        const inlineSize = state[containerName]?.inlineSize;
        if (!inlineSize) return UNMEASURED;
        if (!lutSizes) return 0;
        return lutSizes.findIndex(
          ([[minWidth, maxWidth]]) =>
            (!minWidth || inlineSize >= minWidth) && (!maxWidth || inlineSize <= maxWidth)
        );
      },
      [containerName, lutSizes]
    )
  );

  return useMemo(() => {
    if (tier === UNMEASURED) return undefined;
    const adSizes = sizes !== undefined ? sizes : lutSizes ? lutSizes[tier]?.[1] ?? [] : undefined;
    if (!adSizes || (!maxHeight && !maxWidth)) return adSizes;
    return adSizes.filter(([w, h]) => {
      if (maxHeight && h > maxHeight) return false;
      if (maxWidth && w > maxWidth) return false;
      return true;
    });
  }, [tier, sizes, lutSizes, maxHeight, maxWidth]);
}

const UNMEASURED = -2;

/**
 * Container queries rather than a measured width, so the server-rendered box already has its height
 * (and, with `fitWidth`, its width cap) and nothing shifts when the page hydrates.
 */
function AdunitLutStyles({
  className,
  style,
  children,
  lutSizes,
  maxHeight,
  maxWidth,
  preserveLayout,
  fitWidth,
}: {
  lutSizes: AdSizeLUT[];
  maxHeight?: number;
  maxWidth?: number;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  preserveLayout: boolean;
  fitWidth: boolean;
}) {
  const { containerName } = useContainerContext();
  const id = `ad-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  // Reversed: in CSS the last matching rule wins, and the first entry should.
  const rules =
    preserveLayout || fitWidth
      ? [...lutSizes]
          .reverse()
          .map(([[minWidth, maxWidth_], sizes]) => {
            const conditions = [
              minWidth ? `(min-width: ${minWidth}px)` : null,
              maxWidth_ ? `(max-width: ${maxWidth_}px)` : null,
            ].filter(Boolean);
            const declarations = [
              preserveLayout && `min-height: ${getMaxHeight(sizes, { maxHeight, maxWidth })}px;`,
              fitWidth &&
                `max-width: ${Math.max(
                  ...sizes.map(([w]) => w)
                )}px; width: fit-content; margin-inline: auto;`,
            ].filter(Boolean);
            const rule = `.${id} { ${declarations.join(' ')} }`;
            return conditions.length
              ? `@container ${containerName} ${conditions.join(' and ')} { ${rule} }`
              : rule;
          })
          .join('\n')
      : '';

  return (
    <>
      {rules && <style>{rules}</style>}
      <div className={clsx(id, className)} style={style}>
        {children}
      </div>
    </>
  );
}
