import { AdUnitAdhesive } from '~/components/Ads/AdUnit';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { IconX } from '@tabler/icons-react';
import { AdUnitRenderable } from '~/components/Ads/AdUnitRenderable';
import { useAdsContext } from '~/components/Ads/AdsProvider';
import { SparteoPlacement } from '~/components/Ads/Sparteo/SparteoPlacement';
import { isModeratorOnlyRoute } from '~/components/AppLayout/moderator-only-routes';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsMobileDevice } from '~/hooks/useIsMobile';
import { useMusicPlayerActive } from '~/store/music-player.store';

const LOAD_FALLBACK_DELAY = 10 * 1000;

function AdhesiveAdContent() {
  const [closed, setClosed] = useState(false);
  const tracked = AdUnitAdhesive.useImpressionTracked();
  const { adsBlocked } = useAdsContext();

  // If no impression registers within the grace period the ad failed to fill; let users close the
  // bar to reclaim the space.
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    if (tracked) return;
    const timeout = setTimeout(() => setLoadFailed(true), LOAD_FALLBACK_DELAY);
    return () => clearTimeout(timeout);
  }, [tracked]);

  // Blocked ads render the support-us placeholder (no impression), so allow closing immediately.
  const canClose = adsBlocked === true || loadFailed;
  if (closed) return null;

  return (
    // The adhesive unit renders the support-us image itself when blocked; we just
    // reserve the bar height so the footer neither goes blank nor shifts.
    <AdUnitRenderable>
      <div
        className="relative flex justify-center border-t border-gray-3 bg-gray-2 dark:border-dark-4 dark:bg-dark-9"
        // 🔴 READ BY CSS, NOT BY JS. `globals.css` keys
        // `#__next:has([data-adhesive-ad])` off this attribute to zero
        // `--safe-area-inset-bottom-unpaid`, which is how `AppFooter` knows that
        // something below it is already paying. It has to sit on the BAR — the
        // element that actually pays — rather than on a wrapper, so that it
        // appears and disappears with the payment it stands for. Renaming it
        // silently returns the footer to paying as well (a 34px gap); the
        // ledger in viewport-fit-cover.test.ts pins the pair.
        data-adhesive-ad=""
        // This bar is the LAST flex child of the 100%-height `#__next` column, so
        // on phones, for every logged-out / free user it defines the viewport's bottom edge —
        // and it is not `position: fixed`, so no fixed/sticky audit finds it.
        //
        // The inset is added to `minHeight` as well as paid as padding: with the
        // global `box-sizing: border-box`, padding alone would eat the ad's own
        // 50px out of the same box. Together these keep exactly the 50px of
        // ad that was visible before `viewport-fit=cover`, now sitting above the
        // home indicator instead of partly behind it.
        style={{
          minHeight: 'calc(50px + var(--safe-area-inset-bottom))',
          paddingBottom: 'var(--safe-area-inset-bottom)',
        }}
      >
        <AdUnitAdhesive maxHeight={50} preserveLayout={false} />
        {canClose && (
          <button
            // `inset-y-0` would stretch the close button through the padding and
            // put its tap target under the home indicator. `right-0` is the same
            // mistake on the other axis: the bar spans the full width, so in
            // landscape this 36px-wide button sits entirely inside the ~47px
            // right cutout strip.
            className="absolute bottom-[var(--safe-area-inset-bottom)] right-[var(--safe-area-inset-right)] top-0 flex w-9 items-center justify-center bg-gray-0/50 dark:bg-dark-6/50"
            onClick={() => setClosed(true)}
            aria-label="Close ad"
          >
            <IconX size={18} />
          </button>
        )}
      </div>
    </AdUnitRenderable>
  );
}

/** Positions against the nearest `relative` ancestor. */
function AdCloseButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      className="absolute left-1 top-1 z-10 flex size-5 items-center justify-center rounded-full border border-gray-3 bg-gray-0 shadow-sm dark:border-dark-4 dark:bg-dark-6"
      onClick={onClick}
      aria-label="Close ad"
    >
      <IconX size={12} stroke={3} />
    </button>
  );
}

/** The footer ad's support-us image (ads blocked) can be closed; no other placeholder can. */
function CloseableWhenBlocked({ children }: { children: React.ReactNode }) {
  const { adsBlocked } = useAdsContext();
  const [closed, setClosed] = useState(false);
  if (closed) return null;

  return (
    // Gated here too, so a blocked browser never gets a close button over an ad that isn't rendered.
    <AdUnitRenderable>
      <div className="flex justify-center">
        <div className="relative">
          {children}
          {adsBlocked === true && <AdCloseButton onClick={() => setClosed(true)} />}
        </div>
      </div>
    </AdUnitRenderable>
  );
}

function DirectFooterAd() {
  const [closed, setClosed] = useState(false);
  const tracked = AdUnitAdhesive.useImpressionTracked();
  const { adsBlocked } = useAdsContext();
  if (closed) return null;

  return (
    <div className="flex justify-center">
      <div className="relative">
        <AdUnitAdhesive maxHeight={90} preserveLayout={false} />
        {(tracked || adsBlocked === true) && <AdCloseButton onClick={() => setClosed(true)} />}
      </div>
    </div>
  );
}

/** The music player takes the ad's place while it is active. */
export function useBottomAdHidden() {
  const currentUser = useCurrentUser();
  const router = useRouter();
  const musicPlayerActive = useMusicPlayerActive();
  return !!currentUser?.isPaidMember || musicPlayerActive || isModeratorOnlyRoute(router.pathname);
}

/** Desktop's bottom ad. Lives inside `AppFooter`, but stays on screen when the footer slides out. */
export function FooterAd() {
  const isMobile = useIsMobileDevice();
  return isMobile === false ? <DesktopFooterAd /> : null;
}

function DesktopFooterAd() {
  const { useDirectAds } = useAdsContext();
  const hidden = useBottomAdHidden();
  if (hidden) return null;

  return (
    // Contains any z-index the ad brings, so the floating buttons stay on top.
    <div className="isolate">
      {useDirectAds ? (
        <DirectFooterAd />
      ) : (
        <CloseableWhenBlocked>
          <SparteoPlacement
            placement="sticky-footer"
            preserveLayout={false}
            fitWidth
            background="transparent"
          />
        </CloseableWhenBlocked>
      )}
    </div>
  );
}

function SparteoAdhesiveBar() {
  return (
    <AdUnitRenderable>
      <div
        // Read by globals.css (bottom-edge handover).
        data-adhesive-ad=""
        style={{ paddingBottom: 'var(--safe-area-inset-bottom)' }}
      >
        <CloseableWhenBlocked>
          <SparteoPlacement
            placement="sticky-footer"
            preserveLayout={false}
            fitWidth
            background="transparent"
          />
        </CloseableWhenBlocked>
      </div>
    </AdUnitRenderable>
  );
}

/** The phone bar under `AppFooter` (desktop's ad is `FooterAd`). */
export function AdhesiveAd() {
  const { useDirectAds } = useAdsContext();
  const isMobile = useIsMobileDevice();
  if (!isMobile) return null;
  return useDirectAds ? <AdhesiveAdContent /> : <SparteoAdhesiveBar />;
}

/** Image detail's bottom ad off mobile devices (they get `AdhesiveAd`): under the image column so the sidebar keeps its height. */
export function ImageDetailFooterAd() {
  const { useDirectAds } = useAdsContext();

  return (
    // `!h-auto`: ContainerProvider is `h-full`, which would take the column's height. Rendered from the
    // server so desktop keeps its space at first paint. CSS hides it on touch devices, which
    // ImageDetail2 then stops rendering it for once `useIsMobileDevice` resolves.
    <ContainerProvider
      containerName="image-detail-footer-ad"
      className="!h-auto w-full shrink-0 [@media(any-pointer:coarse)]:hidden"
    >
      <CloseableWhenBlocked>
        {useDirectAds ? (
          <AdUnitAdhesive maxHeight={90} />
        ) : (
          <SparteoPlacement placement="sticky-footer" fitWidth background="transparent" />
        )}
      </CloseableWhenBlocked>
    </ContainerProvider>
  );
}
