import React, { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import type * as AdsProvider from '~/components/Ads/AdsProvider';
import type * as AdsUtils from '~/components/Ads/ads.utils';
import type * as BrowsingLevel from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as CardContext from '~/components/Cards/ModelCardContext';
import type * as ModelCardUtils from '~/components/Cards/model-card.utils';
import type * as ModelUtils from '~/components/Model/model.utils';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type * as Trpc from '~/utils/trpc';

// The seam, end to end with nothing between stubbed: the models page opts its feed in
// (`firstRowPriority`), the grid marks its first row, ModelCard and AspectRatioImageCard pass the
// mark on, and EdgeImage puts it on the <img>. What the browser needs to start that image at once
// and paint it as soon as it loads is all in the first commit: the <img> exists, asks for high
// priority, and is not under the card's opacity-0 fade — before the visibility observer has
// reported anything. A feed that does not opt in shows the old behaviour: no image until a report.

const COLUMN_WIDTH = 200;
const COLUMNS = 3;

vi.mock('~/components/Model/model.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelUtils>()),
  useModelFilters: () => ({}),
  useQueryModels: () => ({
    models: Array.from({ length: 12 }, (_, i) => model(1 + i)),
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
    hasNextPage: false,
    isRefetching: false,
    isFetching: false,
    isError: false,
  }),
}));
vi.mock('~/components/Search/useSearchRefusal', () => ({
  useSearchRefusal: () => ({ refusal: undefined }),
}));
vi.mock('~/hooks/useEngagedModelMembership', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useEngagedModelsPrefetch: () => undefined,
  useEngagedModelMembership: () => ({
    isEngaged: () => false,
    types: [],
    isLoading: false,
    isKnown: true,
  }),
}));
vi.mock('~/components/Cards/ModelCardContext', async (importOriginal) => ({
  ...(await importOriginal<typeof CardContext>()),
  useModelCardContext: () => ({
    useModelVersionRedirect: false,
    activeBaseModels: undefined,
    salesByModelId: undefined,
    hasSaleProvider: false,
  }),
  useModelSaleBadge: () => undefined,
  useModelSaleBadges: () => ({}),
}));
vi.mock('~/components/Cards/model-card.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelCardUtils>()),
  getCardBaseModels: () => [],
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({}),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevel>()),
  useBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/components/Ads/AdsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AdsProvider>()),
  useAdsContext: () => ({ adsEnabled: false, useDirectAds: false }),
}));
vi.mock('~/components/Ads/ads.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof AdsUtils>()),
  useCreateAdFeed: () => (args: { data: unknown[] }) =>
    args.data.map((item) => ({ type: 'data' as const, data: item })),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof Trpc>()), trpc: makeTrpcProxy() };
});
// The card's chrome, none of which is on the path from the grid to the image.
vi.mock('~/components/Cards/ModelCardContextMenu', () => ({ ModelCardContextMenu: () => null }));
vi.mock('~/components/Cards/components/RemixButton', () => ({ RemixButton: () => null }));
vi.mock('~/components/CivitaiLink/CivitaiLinkManageButton', () => ({
  CivitaiLinkManageButton: () => null,
}));
vi.mock('~/components/UserAvatar/UserAvatarSimple', () => ({ UserAvatarSimple: () => null }));
vi.mock('~/components/Model/ModelTypeBadge/ModelTypeBadge', () => ({ ModelTypeBadge: () => null }));
vi.mock('~/components/Buzz/InteractiveTipBuzzButton', () => ({
  InteractiveTipBuzzButton: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useBuzzTippingStore: () => 0,
}));
vi.mock('~/components/Metrics', () => ({
  Metrics: ({ children, initial }: any) => children(initial),
  AnimatedCount: ({ value }: any) => <>{value}</>,
}));

import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { ModelsInfinite } from '~/components/Model/Infinite/ModelsInfinite';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../../test/component-setup';

function model(id: number) {
  return {
    id,
    name: `Model ${id}`,
    poi: false,
    minor: false,
    nsfw: false,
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
    <BrowserSettingsProvider>
      <ScrollAreaContext.Provider value={{ ref: scrollRef as React.RefObject<HTMLDivElement> }}>
        <ContainerProvider containerName="main" style={{ width: 700 }}>
          <div ref={scrollRef} style={{ height: 900, width: 700, overflowY: 'auto' }}>
            <IntersectionObserverProvider>
              <MasonryProvider
                columnWidth={COLUMN_WIDTH}
                maxColumnCount={COLUMNS}
                style={{ width: 700 }}
              >
                <ModelsInfinite disableStoreFilters firstRowPriority={firstRowPriority} />
              </MasonryProvider>
            </IntersectionObserverProvider>
          </div>
        </ContainerProvider>
      </ScrollAreaContext.Provider>
    </BrowserSettingsProvider>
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
