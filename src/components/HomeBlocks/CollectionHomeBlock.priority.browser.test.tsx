import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import type * as Trpc from '~/utils/trpc';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';

// The home page's first block of cards is on screen at first paint, so the page marks it
// `priority`, and the block hands priority to its first cards (HOME_BLOCK_PRIORITY_ITEMS). Any
// other block, and the rest of this one, gets none.

const h = vi.hoisted(() => ({
  items: [] as { type: 'image'; data: { id: number; user: { id: number } } }[],
}));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ articles: true }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof Trpc>()),
    trpc: makeTrpcProxy({
      'homeBlock.getHomeBlock': {
        useQuery: () => ({
          data: { id: 1, collection: { id: 9, name: 'Featured', mode: null, items: h.items } },
          isLoading: false,
        }),
      },
    }),
  };
});
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', () => ({
  useApplyHiddenPreferences: ({ data }: { data: unknown[] }) => ({
    items: data,
    loadingPreferences: false,
  }),
}));
vi.mock('~/components/Reaction/useHydratedImageReactions', () => ({
  useHydratedImageReactions: (items: unknown) => items,
}));
vi.mock('~/components/Decorations/useViewerEventDecorations', () => ({
  useViewerEventDecorations: (items: unknown) => items,
}));
vi.mock('~/components/Cards/ImageCard', () => ({
  ImageCard: ({ data, priority }: { data: { id: number }; priority?: boolean }) => (
    <div data-testid="card" data-id={data.id} data-priority={String(!!priority)} />
  ),
}));

import { CollectionHomeBlock } from '~/components/HomeBlocks/CollectionHomeBlock';
import { HOME_BLOCK_PRIORITY_ITEMS } from '~/components/HomeBlocks/homeBlockPriority';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { renderWithProviders } from '../../../test/component-setup';

const ITEMS = HOME_BLOCK_PRIORITY_ITEMS + 6;

function renderBlock(priority?: boolean) {
  // Distinct creators, so the per-user cap keeps every item.
  h.items = Array.from({ length: ITEMS }, (_, i) => ({
    type: 'image' as const,
    data: { id: 101 + i, user: { id: 1 + i } },
  }));
  return renderWithProviders(
    <MasonryProvider columnWidth={300} maxColumnCount={4}>
      <CollectionHomeBlock
        homeBlockId={1}
        blockIndex={0}
        priority={priority}
        metadata={{ title: 'Featured', collection: { id: 9, rows: 2 } } as never}
      />
    </MasonryProvider>
  );
}

/** Rendered cards in order, and whether each is priority. */
const cards = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-testid="card"]')).map(
    (card) => card.dataset.priority
  );

afterEach(() => cleanup());

describe('home block priority', () => {
  test("the page's first block of cards gives priority to its first cards only", async () => {
    renderBlock(true);
    await vi.waitFor(() => expect(cards().length).toBeGreaterThan(HOME_BLOCK_PRIORITY_ITEMS));
    const shown = cards();
    expect(shown.slice(0, HOME_BLOCK_PRIORITY_ITEMS)).toEqual(
      Array.from({ length: HOME_BLOCK_PRIORITY_ITEMS }, () => 'true')
    );
    expect(shown.slice(HOME_BLOCK_PRIORITY_ITEMS).every((p) => p === 'false')).toBe(true);
  });

  test('any other block gives none', async () => {
    renderBlock();
    await vi.waitFor(() => expect(cards().length).toBeGreaterThan(HOME_BLOCK_PRIORITY_ITEMS));
    expect(cards().every((p) => p === 'false')).toBe(true);
  });
});
