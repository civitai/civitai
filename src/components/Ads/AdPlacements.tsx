import type { ComponentType } from 'react';
import type { AdFrameProps } from '~/components/Ads/ad-frame';
import { useAdsContext } from '~/components/Ads/AdsProvider';
import { AdUnitIncontent_1, AdUnitSide_1, AdUnitSide_2, AdUnitTop } from '~/components/Ads/AdUnit';
import type {
  SparteoPlacementName,
  SparteoPlacementProps,
} from '~/components/Ads/Sparteo/SparteoPlacement';
import { SparteoPlacement } from '~/components/Ads/Sparteo/SparteoPlacement';

type DirectUnitProps = Omit<AdFrameProps, 'sizes' | 'lutSizes'>;

function adPlacement(placement: SparteoPlacementName, DirectUnit: ComponentType<DirectUnitProps>) {
  function AdPlacement({ background, ...props }: SparteoPlacementProps) {
    const { useDirectAds } = useAdsContext();
    return useDirectAds ? (
      <DirectUnit {...props} />
    ) : (
      <SparteoPlacement placement={placement} background={background} {...props} />
    );
  }
  return AdPlacement;
}

function sparteoOnlyPlacement(placement: SparteoPlacementName) {
  function AdPlacement(props: SparteoPlacementProps) {
    const { useDirectAds } = useAdsContext();
    return useDirectAds ? null : <SparteoPlacement placement={placement} {...props} />;
  }
  return AdPlacement;
}

export const AdBanner = adPlacement('banner', AdUnitTop);
export const AdSideTall = adPlacement('side-tall', AdUnitSide_1);
export const AdSide = adPlacement('side', AdUnitSide_2);
export const AdFeed = adPlacement('feed', AdUnitIncontent_1);
// .com only: under the model version's download section, which .red leaves without an ad.
export const AdSideTallComOnly = sparteoOnlyPlacement('side-tall');

// Sparteo monetises post pages with its own sticky formats only, so this banner is .red-only for now.
export function AdPostBanner(props: DirectUnitProps) {
  const { useDirectAds } = useAdsContext();
  return useDirectAds ? <AdUnitTop {...props} /> : null;
}
