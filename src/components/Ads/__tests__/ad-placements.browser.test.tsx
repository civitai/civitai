import type { ReactNode } from 'react';
import { act, useRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { FooterAd, ImageDetailFooterAd } from '~/components/Ads/AdhesiveAd';
import { AdBanner, AdFeed, AdPostBanner, AdSideTallComOnly } from '~/components/Ads/AdPlacements';
import { AdsContext } from '~/components/Ads/AdsProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { cleanup } from 'vitest-browser-react';
import { renderWithProviders } from '../../../../test/component-setup';

afterEach(() => {
  dialogStore.closeAll();
  cleanup();
});

async function renderOn(
  domain: 'com' | 'red',
  ui: ReactNode,
  containerWidth?: number,
  { adsBlocked = false, adsEnabled = true } = {}
) {
  return await renderWithProviders(
    <AdsContext.Provider
      value={{
        adsBlocked,
        adsEnabled,
        adTagAllowed: true,
        useDirectAds: domain === 'red',
      }}
    >
      <ContainerProvider
        containerName="test"
        // The `@container` utility isn't loaded in component tests.
        style={containerWidth ? { containerType: 'inline-size', width: containerWidth } : undefined}
      >
        {ui}
      </ContainerProvider>
    </AdsContext.Provider>
  );
}

describe('ad placements by domain', () => {
  it('renders an empty Sparteo box on .com', async () => {
    const { container } = await renderOn('com', <AdFeed />);
    const box = container.querySelector('.civ-p.civ-p-feed');
    expect(box).not.toBeNull();
    expect(box!.children).toHaveLength(0);
  });

  it('renders the direct unit, not a Sparteo box, on .red', async () => {
    const { container } = await renderOn('red', <AdFeed />);
    expect(container.querySelector('.civ-p')).toBeNull();
    expect(container.querySelector('.box-content')).not.toBeNull();
  });

  it('leaves the post-image banner to Sparteo on .com', async () => {
    const { container } = await renderOn('com', <AdPostBanner />);
    expect(container.querySelector('.civ-p')).toBeNull();
  });

  // No Tailwind in component tests, so assert the inline variable, not the computed colour.
  it('passes a background override to the .com box', async () => {
    const { container } = await renderOn('com', <AdFeed background="rgb(1, 2, 3)" />);
    const box = container.querySelector<HTMLElement>('.civ-p-feed')!;
    expect(box.style.getPropertyValue('--civ-p-bg')).toBe('rgb(1, 2, 3)');
  });

  it.each([
    [700, '280px'],
    [900, '90px'],
  ])(
    'reserves the banner height for a %ipx container from the first render',
    async (width, height) => {
      const { container } = await renderOn('com', <AdBanner />, width);
      expect(getComputedStyle(container.querySelector('.civ-p-banner')!).minHeight).toBe(height);
    }
  );

  it('renders the .com-only placement on .com', async () => {
    // Side placements render only where the scroll area is at least 1200px wide.
    function WideScrollArea({ children }: { children: ReactNode }) {
      const ref = useRef<HTMLDivElement>(null);
      return (
        <div ref={ref} style={{ width: 1300 }}>
          <ScrollAreaContext.Provider value={{ ref }}>{children}</ScrollAreaContext.Provider>
        </div>
      );
    }
    const { container } = await renderOn(
      'com',
      <WideScrollArea>
        <AdSideTallComOnly />
      </WideScrollArea>,
      1300
    );
    expect(getComputedStyle(container.querySelector('.civ-p-side-tall')!).minHeight).toBe('600px');
  });

  it('renders the .com-only placement nowhere on .red', async () => {
    const { container } = await renderOn('red', <AdSideTallComOnly />);
    expect(container.querySelector('.civ-p, .box-content')).toBeNull();
  });

  it('takes the page box out of the DOM while a dialog is open, and puts it back after', async () => {
    const { container } = await renderOn('com', <AdFeed />);
    expect(container.querySelector('.civ-p-feed')).not.toBeNull();
    act(() => dialogStore.trigger({ id: 'cover', component: () => null }));
    expect(container.querySelector('.civ-p')).toBeNull();
    act(() => dialogStore.closeById('cover'));
    expect(container.querySelector('.civ-p-feed')).not.toBeNull();
  });

  it('gives image detail a Sparteo footer box on .com', async () => {
    const { container } = await renderOn('com', <ImageDetailFooterAd />);
    expect(container.querySelector('.civ-p-sticky-footer')).not.toBeNull();
  });

  it('gives image detail the direct footer bar on .red', async () => {
    const { container } = await renderOn('red', <ImageDetailFooterAd />);
    expect(container.querySelector('.box-content')).not.toBeNull();
    expect(container.querySelector('.civ-p')).toBeNull();
  });

  it('lets the .com footer ad support-us image be closed', async () => {
    const { container } = await renderOn('com', <FooterAd />, undefined, { adsBlocked: true });
    expect(container.querySelector('a[href="/pricing"]')).not.toBeNull();
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close ad"]');
    expect(close).not.toBeNull();
    act(() => close!.click());
    expect(container.querySelector('a[href="/pricing"]')).toBeNull();
  });

  it('gives the unblocked .com footer box no close button', async () => {
    const { container } = await renderOn('com', <FooterAd />);
    expect(container.querySelector('.civ-p-sticky-footer')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Close ad"]')).toBeNull();
  });

  it('gives a blocked browser no close button when the footer ad is not rendered', async () => {
    const { container } = await renderOn('com', <FooterAd />, undefined, {
      adsBlocked: true,
      adsEnabled: false,
    });
    expect(container.querySelector('button[aria-label="Close ad"]')).toBeNull();
  });

  it.each(['com', 'red'] as const)(
    'lets the image detail support-us image be closed on .%s',
    async (domain) => {
      const { container } = await renderOn(domain, <ImageDetailFooterAd />, undefined, {
        adsBlocked: true,
      });
      const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close ad"]');
      expect(close).not.toBeNull();
      act(() => close!.click());
      expect(container.querySelector('a[href="/pricing"]')).toBeNull();
      expect(container.querySelector('button[aria-label="Close ad"]')).toBeNull();
    }
  );

  it('gives the unblocked image detail box no close button', async () => {
    const { container } = await renderOn('com', <ImageDetailFooterAd />);
    expect(container.querySelector('.civ-p-sticky-footer')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Close ad"]')).toBeNull();
  });
});
