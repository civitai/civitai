import clsx from 'clsx';
import type { CSSProperties, ReactNode } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { useAdsContext } from '~/components/Ads/AdsProvider';
import { SupportUs } from '~/components/Ads/SupportUs';
import {
  useContainerContext,
  useContainerProviderStore,
} from '~/components/ContainerProvider/ContainerProvider';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';

export type AdSize = [width: number, height: number];
type ContainerSize = [minWidth?: number, maxWidth?: number];
export type AdSizeLUT = [containerSize: ContainerSize, adSizes: AdSize[]];

export type AdFrameProps = {
  sizes?: AdSize[] | null;
  lutSizes?: AdSizeLUT[];
  maxHeight?: number;
  maxWidth?: number;
  preserveLayout?: boolean;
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
  className,
  style,
  children,
}: AdFrameProps & { children?: (adSizes: AdSize[] | null | undefined) => ReactNode }) {
  const { adsBlocked } = useAdsContext();
  const adSizes = useAdSizes({ sizes, lutSizes, maxHeight, maxWidth });

  if (adSizes && !adSizes.length) return null;

  // Blocked: render the support-us element outside the ad container, so cosmetic filters that strip
  // ad slots miss it.
  if (adsBlocked) {
    if (!adSizes?.length) return null;
    return (
      <SupportUs
        maxWidth={Math.max(...adSizes.map(([w]) => w))}
        maxHeight={Math.max(...adSizes.map(([, h]) => h))}
      />
    );
  }

  const content = children?.(adSizes);

  const frameClassName = clsx(
    'relative box-content flex flex-col items-center justify-center gap-2',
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
  const ref = useScrollAreaRef();
  const [adSizes, setAdSizes] = useState<AdSize[] | null | undefined>(undefined);

  useEffect(() => {
    function handleSetAdSizes(sizes: AdSize[] | null) {
      if (!sizes || (!maxHeight && !maxWidth)) setAdSizes(sizes);
      else
        setAdSizes(
          sizes.filter(([w, h]) => {
            if (maxHeight && h > maxHeight) return false;
            if (maxWidth && w > maxWidth) return false;
            return true;
          })
        );
    }

    if (sizes || sizes === null) handleSetAdSizes(sizes);
    else if (lutSizes) {
      const width = ref?.current?.clientWidth ?? window.innerWidth;
      const adSizes = lutSizes
        ?.filter(([[minWidth, maxWidth]]) => {
          if (minWidth && width < minWidth) return false;
          if (maxWidth && width > maxWidth) return false;
          return true;
        })
        .flatMap(([_, sizes]) => sizes);
      handleSetAdSizes(adSizes);
    }
  }, []);

  return adSizes;
}

function AdunitLutStyles({
  className,
  style,
  children,
  lutSizes,
  maxHeight,
  maxWidth,
  preserveLayout,
}: {
  lutSizes: AdSizeLUT[];
  maxHeight?: number;
  maxWidth?: number;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  preserveLayout: boolean;
}) {
  const { nodeRef, containerName } = useContainerContext();
  const sizes = useContainerProviderStore(
    useCallback((state) => {
      const inlineSize = state[containerName]?.inlineSize ?? nodeRef.current?.offsetWidth ?? 0;
      return lutSizes.find(([[minWidth, maxWidth]]) => {
        if (minWidth && inlineSize < minWidth) return false;
        if (maxWidth && inlineSize > maxWidth) return false;
        return true;
      })?.[1];
    }, [])
  );

  return (
    <div
      className={className}
      style={
        preserveLayout && sizes
          ? {
              ...style,
              minHeight: getMaxHeight(sizes, {
                maxHeight,
                maxWidth,
              }),
            }
          : style
      }
    >
      {children}
    </div>
  );
}
