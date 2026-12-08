import type { ReactNode } from 'react';
import { act, useRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { AdhesiveAd } from '~/components/Ads/AdhesiveAd';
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

async function renderOn(domain: 'com' | 'red', ui: ReactNode, containerWidth?: number) {
  return await renderWithProviders(
    <AdsContext.Provider
      value={{
        adsBlocked: false,
        adsEnabled: true,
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

  it('leaves the footer and the post-image banner to Sparteo on .com', async () => {
    const { container } = await renderOn(
      'com',
      <>
        <AdhesiveAd />
        <AdPostBanner />
      </>
    );
    expect(container.querySelector('.civ-p')).toBeNull();
    expect(container.querySelector('[data-adhesive-ad]')).toBeNull();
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

  it('keeps the footer on .red', async () => {
    const { container } = await renderOn('red', <AdhesiveAd />);
    expect(container.querySelector('[data-adhesive-ad]')).not.toBeNull();
  });
});
