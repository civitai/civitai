import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAdPageNsfwLevel } from '~/components/Ads/AdsProvider';
import type { AdFrameProps, AdSize, AdSizeLUT } from '~/components/Ads/ad-frame';
import { AdFrame } from '~/components/Ads/ad-frame';
import { AdUnitRenderable } from '~/components/Ads/AdUnitRenderable';
import { useViewerBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';
import { useAdUnitImpressionTracked } from '~/components/Ads/useAdUnitImpressionTracked';
import {
  useContainerContext,
  useContainerWidth,
} from '~/components/ContainerProvider/ContainerProvider';
import { useInView as useInViewStandalone } from 'react-intersection-observer';
import { useIsFrontLayer } from '~/components/Dialog/dialogId';
import { env } from '~/env/client';
import { isDev } from '~/env/other';
import { usePausableInterval } from '~/utils/timer.utils';
import { getMatchingPathname } from '~/shared/constants/pathname.constants';

/** A direct (.red) ad unit: Civitai's own ad server fills it. */
export function adUnitFactory(factoryArgs: {
  adUnit: string;
  sizes?: AdSize[] | null;
  lutSizes?: AdSizeLUT[];
  id?: string;
}) {
  const { adUnit, id, ...sizeArgs } = factoryArgs;

  function AdUnit(props: Omit<AdFrameProps, 'sizes' | 'lutSizes'>) {
    return (
      <AdUnitRenderable>
        <AdFrame {...sizeArgs} {...props}>
          {(adSizes) =>
            adSizes !== undefined && (
              <CivitaiAdUnit
                adUnit={adUnit}
                id={id}
                maxHeight={getDirectAdMaxHeight(adSizes, props.maxHeight)}
              />
            )
          }
        </AdFrame>
      </AdUnitRenderable>
    );
  }

  AdUnit.useImpressionTracked = function () {
    return useAdUnitImpressionTracked(adUnit);
  };

  return AdUnit;
}

// [1, 1] and [8, 1] are fluid markers, not creative sizes the direct ad server can match.
function getDirectAdMaxHeight(sizes: AdSize[] | null, maxHeight?: number) {
  const heights = (sizes ?? []).map(([, h]) => h).filter((h) => h > 1);
  return heights.length ? Math.max(...heights) : maxHeight;
}

const civitaiAdvertisingUrl = isDev ? 'http://localhost:5173' : 'https://advertising.civitai.com';
function CivitaiAdUnit(props: { adUnit: string; id?: string; maxHeight?: number }) {
  const [id, setId] = useState(props.id);
  const [imgLoaded, setImgLoaded] = useState(false);
  const { nodeRef } = useContainerContext();
  const containerWidth = useContainerWidth();
  const node = useScrollAreaRef();
  // Two facts for the ad server, which combines them: what the viewer allows (domain cap
  // included) and the rating of the content on the page, when the page has one
  const browsingLevel = useViewerBrowsingLevelDebounced();
  const pageNsfwLevel = useAdPageNsfwLevel();
  const fetchingRef = React.useRef(false);
  const impressionRef = React.useRef(false);
  const [data, setData] = useState<{
    url: string;
    trace: string;
    cta?: string;
    nsfwLevel?: number;
    next?: boolean;
  } | null>(null);

  const { ref, inView: intersecting } = useInViewStandalone({
    root: node?.current ?? nodeRef?.current ?? undefined,
    threshold: 0.5,
  });
  // A dialog over the unit still intersects, so it must also be in front to serve or count impressions.
  const front = useIsFrontLayer();
  const inView = intersecting && front;

  const traceRef = useRef<string>();
  const containerWidthRef = useRef(containerWidth ?? 0);
  containerWidthRef.current = containerWidth ?? 0;

  const handleServe = useCallback(() => {
    const id = props.id ?? crypto.randomUUID();
    if (!props.id) setId(id);
    if (fetchingRef.current || document.visibilityState !== 'visible') return;
    if (!containerWidthRef.current) return;
    fetchingRef.current = true;
    const type = adunitToCivitaiMap[props.adUnit];
    const searchParams = new URLSearchParams(
      `placement=${id}&name=${type}&container=${containerWidthRef.current}&browsingLevel=${browsingLevel}`
    );
    if (pageNsfwLevel) searchParams.append('nsfwLevel', String(pageNsfwLevel));
    if (props.maxHeight) searchParams.append('maxHeight', String(props.maxHeight));
    if (traceRef.current) searchParams.append('trace', traceRef.current);
    fetch(`${civitaiAdvertisingUrl}/api/v1/serve?${searchParams.toString()}`, {
      credentials: 'include',
    })
      .then(async (res) => {
        if (res.ok) {
          const data = await res.json();
          setData(data);
          traceRef.current = data.trace;
          fetchingRef.current = !data?.next;
        } else {
          fetchingRef.current = false;
        }
        impressionRef.current = false;
      })
      .catch(() => {
        fetchingRef.current = false;
        impressionRef.current = false;
      });
  }, [browsingLevel, pageNsfwLevel, props.adUnit, props.id, props.maxHeight]);

  const interval = usePausableInterval(handleServe, 30 * 1000);

  const hasContainerWidth = !!containerWidth;
  useEffect(() => {
    if (inView && !data) handleServe();
  }, [inView, data, handleServe, hasContainerWidth]);

  useEffect(() => {
    if (inView) interval.start();
    else interval.pause();
  }, [inView, handleServe, interval.start, interval.pause]);

  useEffect(() => {
    return () => {
      interval.stop();
    };
  }, [interval.stop]);

  useEffect(() => {
    function handleVisibilityChange() {
      if (document.visibilityState === 'visible' && inView) {
        interval.start();
      } else {
        interval.pause();
      }
    }

    window.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [interval.start, interval.pause, inView]);

  useEffect(() => {
    function handleImpression() {
      if (impressionRef.current) return;
      if (imgLoaded && inView && data && document.visibilityState === 'visible') {
        impressionRef.current = true;
        fetch(`${civitaiAdvertisingUrl}/api/v1/view?trace=${data.trace}`, {
          method: 'POST',
          credentials: 'include',
          body: JSON.stringify({ pathname: getMatchingPathname(window.location.pathname) }),
          headers: {
            'Content-Type': 'application/json',
          },
        })
          .then(() => {
            window.dispatchEvent(
              new CustomEvent('civitai-custom-ad-impression', { detail: props.adUnit })
            );
          })
          .catch(() => {
            // Impression tracking failed — not critical, allow retry on next cycle
            impressionRef.current = false;
          });
      }
    }

    const timeout = setTimeout(handleImpression, 1000);
    return () => {
      clearTimeout(timeout);
    };
  }, [imgLoaded, inView, data, props.adUnit]);

  return (
    <div id={id} ref={ref}>
      {data ? (
        <a
          target="_blank"
          href={`${civitaiAdvertisingUrl}/api/v1/engagement?trace=${data.trace}`}
          aria-label="visit advertiser"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={`${env.NEXT_PUBLIC_IMAGE_LOCATION}/${data.url}/original=true/media.webp`}
            alt="advertisement"
            loading="lazy"
            onLoad={() => setImgLoaded(true)}
          />
        </a>
      ) : null}
    </div>
  );
}

const adunitToCivitaiMap: Record<string, string> = {
  incontent_1: 'feed',
  side_1: 'side_sky',
  side_2: 'side',
  top: 'banner',
  adhesive: 'footer',
};
