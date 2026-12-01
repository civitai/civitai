import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { AdhesiveAd } from '~/components/Ads/AdhesiveAd';
import { AdFeed, AdPostBanner, AdSideTallComOnly } from '~/components/Ads/AdPlacements';
import { AdsContext } from '~/components/Ads/AdsProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { cleanup } from 'vitest-browser-react';
import { renderWithProviders } from '../../../../test/component-setup';

afterEach(() => cleanup());

async function renderOn(domain: 'com' | 'red', ui: ReactNode) {
  return await renderWithProviders(
    <AdsContext.Provider
      value={{ adsBlocked: false, adsEnabled: true, useDirectAds: domain === 'red' }}
    >
      <ContainerProvider containerName="test">{ui}</ContainerProvider>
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

  // Component tests load no Tailwind utilities, so this checks the override reaches the box.
  it('passes a background override to the .com box', async () => {
    const { container } = await renderOn('com', <AdFeed background="rgb(1, 2, 3)" />);
    const box = container.querySelector<HTMLElement>('.civ-p-feed')!;
    expect(box.style.getPropertyValue('--civ-p-bg')).toBe('rgb(1, 2, 3)');
  });

  it('renders the .com-only placement nowhere on .red', async () => {
    const { container } = await renderOn('red', <AdSideTallComOnly />);
    expect(container.querySelector('.civ-p, .box-content')).toBeNull();
  });

  it('keeps the footer on .red', async () => {
    const { container } = await renderOn('red', <AdhesiveAd />);
    expect(container.querySelector('[data-adhesive-ad]')).not.toBeNull();
  });
});
