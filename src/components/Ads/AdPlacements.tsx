import type { ComponentType } from 'react';
import type { AdFrameProps } from '~/components/Ads/ad-frame';
import { useAdsContext } from '~/components/Ads/AdsProvider';
import { AdUnitIncontent_1, AdUnitSide_1, AdUnitSide_2, AdUnitTop } from '~/components/Ads/AdUnit';
import type { SparteoPlacementName } from '~/components/Ads/Sparteo/SparteoPlacement';
import { SparteoPlacement } from '~/components/Ads/Sparteo/SparteoPlacement';

type PlacementProps = Omit<AdFrameProps, 'sizes' | 'lutSizes'>;

function adPlacement(placement: SparteoPlacementName, DirectUnit: ComponentType<PlacementProps>) {
  function AdPlacement(props: PlacementProps) {
    const { useDirectAds } = useAdsContext();
    return useDirectAds ? (
      <DirectUnit {...props} />
    ) : (
      <SparteoPlacement placement={placement} {...props} />
    );
  }
  return AdPlacement;
}

export const AdBanner = adPlacement('banner', AdUnitTop);
export const AdSideTall = adPlacement('side-tall', AdUnitSide_1);
export const AdSide = adPlacement('side', AdUnitSide_2);
export const AdFeed = adPlacement('feed', AdUnitIncontent_1);

// Sparteo monetises post pages with its own sticky formats only, so this banner is .red-only for now.
export function AdPostBanner(props: PlacementProps) {
  const { useDirectAds } = useAdsContext();
  return useDirectAds ? <AdUnitTop {...props} /> : null;
}
