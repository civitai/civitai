import React, { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { AdsContext } from '~/components/Ads/AdsProvider';
import { CivitaiLinkProvider } from '~/components/CivitaiLink/CivitaiLinkProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { ModelsInfinite } from '~/components/Model/Infinite/ModelsInfinite';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FiltersProvider } from '~/providers/FiltersProvider';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../../test/component-setup';

// End to end: ModelsInfinite `firstRowPriority` → MasonryGridVirtual → ModelCard →
// AspectRatioImageCard → EdgeImage → a visible, high-priority <img> before any observer report.
// Real components throughout; only the network and the IntersectionObserver are stood in for.

const COLUMN_WIDTH = 200;
const COLUMNS = 3;
const NO_ADS = { adsEnabled: false, adTagAllowed: false, useDirectAds: false };

const answer = (path: string) => {
  if (path === 'model.getAll')
    return { items: Array.from({ length: 12 }, (_, i) => model(1 + i)), nextCursor: undefined };
  if (path === 'hiddenPreferences.getHidden') return {};
  return undefined;
};

function model(id: number) {
  return {
    id,
    name: `Model ${id}`,
    poi: false,
    minor: false,
    nsfw: false,
    nsfwLevel: 1,
    locked: false,
    availability: 'Public',
    mode: null,
    type: 'Checkpoint',
    publishedAt: null,
    lastVersionAt: null,
    earlyAccessDeadline: null,
    cosmetic: null,
    hashes: [],
    canGenerate: false,
    images: [
      {
        id: 1000 + id,
        url: LOADABLE_IMAGE_DATA_URI,
        type: 'image',
        name: `cover-${id}.jpeg`,
        metadata: null,
        nsfwLevel: 1,
        userId: 99,
        hash: null,
        width: 450,
        height: 600,
      },
    ],
    user: { id: 99, username: 'creator' },
    version: { id: 5000 + id, baseModel: 'SD 1.5', trainingStatus: null },
    rank: {
      downloadCount: 0,
      collectedCount: 0,
      commentCount: 0,
      tippedAmountCount: 0,
      thumbsUpCount: 0,
      thumbsDownCount: 0,
    },
  };
}

/** An observer that never reports: the state of every card in the commit that mounts it. */
class SilentObserver {
  observe() {
    return undefined;
  }
  unobserve() {
    return undefined;
  }
  disconnect() {
    return undefined;
  }
  takeRecords() {
    return [];
  }
}

/** Every <img> as it was at the moment it was inserted, and whether its card showed it then. */
type Mounted = {
  alt: string;
  fetchpriority: string | null;
  loading: string | null;
  opacity: string | null;
};
const mounted: Mounted[] = [];
const imgObserver = new MutationObserver((mutations) => {
  for (const { addedNodes } of mutations)
    for (const node of addedNodes)
      if (node instanceof Element)
        for (const img of [node, ...node.querySelectorAll('img')])
          if (img instanceof HTMLImageElement) {
            const content = img.closest('[data-card-hover]');
            mounted.push({
              alt: img.alt,
              fetchpriority: img.getAttribute('fetchpriority'),
              loading: img.getAttribute('loading'),
              opacity: content ? getComputedStyle(content).opacity : null,
            });
          }
});
imgObserver.observe(document.body, { childList: true, subtree: true });

function Page({ firstRowPriority }: { firstRowPriority?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <ScriptedTrpcNetwork answer={answer}>
      <AppProvider
        seed={1}
        canIndex={false}
        domain="blue"
        host="civitai.com"
        serverDomains={
          {
            blue: { primary: 'civitai.com', aliases: [] },
            red: { primary: 'civitai.red', aliases: [] },
            green: { primary: 'civitai.green', aliases: [] },
          } as never
        }
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed={false}
        // Logged out: no settings to seed, and nobody live.
        settings={undefined as never}
        liveNow={false}
      >
        <SignalProvider>
          <BrowserSettingsProvider>
            <HiddenPreferencesProvider>
              <FiltersProvider>
                <CivitaiLinkProvider>
                  <AdsContext.Provider value={NO_ADS}>
                    <ScrollAreaContext.Provider
                      value={{ ref: scrollRef as React.RefObject<HTMLDivElement> }}
                    >
                      <ContainerProvider containerName="main" style={{ width: 700 }}>
                        <div ref={scrollRef} style={{ height: 900, width: 700, overflowY: 'auto' }}>
                          <IntersectionObserverProvider>
                            <MasonryProvider
                              columnWidth={COLUMN_WIDTH}
                              maxColumnCount={COLUMNS}
                              style={{ width: 700 }}
                            >
                              <ModelsInfinite
                                disableStoreFilters
                                firstRowPriority={firstRowPriority}
                              />
                            </MasonryProvider>
                          </IntersectionObserverProvider>
                        </div>
                      </ContainerProvider>
                    </ScrollAreaContext.Provider>
                  </AdsContext.Provider>
                </CivitaiLinkProvider>
              </FiltersProvider>
            </HiddenPreferencesProvider>
          </BrowserSettingsProvider>
        </SignalProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>
  );
}

beforeEach(() => {
  mounted.length = 0;
  vi.stubGlobal('IntersectionObserver', SilentObserver);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the models feed, from page to <img>', () => {
  test('opted in: the first row mounts visible, high-priority images before any report', async () => {
    renderWithProviders(<Page firstRowPriority />);

    const firstRow = ['cover-1.jpeg', 'cover-2.jpeg', 'cover-3.jpeg'];
    // The grid settles its width and mounts its cards again; every mount is counted, and each one
    // must be right.
    await expect
      .poll(() => [...new Set(mounted.map((img) => img.alt))].sort(), { timeout: 5000 })
      .toEqual(firstRow);
    for (const img of mounted)
      expect(img).toEqual({ alt: img.alt, fetchpriority: 'high', loading: 'eager', opacity: '1' });
  });

  test('not opted in: no card mounts an image until the observer reports it', async () => {
    renderWithProviders(<Page />);

    // The cards themselves rendered; only their media waits.
    await expect
      .poll(() => document.querySelectorAll('[data-card-hover]').length, { timeout: 5000 })
      .toBeGreaterThan(COLUMNS);
    expect(mounted).toEqual([]);
  });
});
