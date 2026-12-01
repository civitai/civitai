import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { AdhesiveAd } from '~/components/Ads/AdhesiveAd';
import { AdFeed, AdPostBanner } from '~/components/Ads/AdPlacements';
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

  it('keeps the footer on .red', async () => {
    const { container } = await renderOn('red', <AdhesiveAd />);
    expect(container.querySelector('[data-adhesive-ad]')).not.toBeNull();
  });
});
