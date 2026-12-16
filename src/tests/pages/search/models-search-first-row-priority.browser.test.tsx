import { describe, expect, test, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import { renderWithProviders } from '../../../../test/component-setup';

// /search/models opens on its results, so the grid marks their first row `priority` (the grid's
// side is `MasonryColumns/firstRowPriority.browser.test.tsx`, the card's is #12543's tests).
// Lives outside `src/pages/` because a test file there is a route to `next build`.

const grid = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));

const hit = (id: number) => ({ id, name: `model ${id}`, versions: [], nsfwLevel: 1 });

// The page module's server half stays out of the browser bundle.
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: (config: unknown) => config,
}));
vi.mock('~/components/MasonryColumns/MasonryGrid', () => ({
  MasonryGrid: (props: Record<string, unknown>) => {
    grid.props.push(props);
    return <div data-testid="grid" />;
  },
}));
vi.mock('~/components/Search/search.utils2', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useInfiniteHitsTransformed: () => ({
    hits: [hit(1), hit(2), hit(3)],
    showMore: () => undefined,
    isLastPage: true,
  }),
  useSearchFeedHits: () => undefined,
}));
vi.mock('react-instantsearch', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useInstantSearch: () => ({ status: 'idle', uiState: {} }),
}));
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', () => ({
  useApplyHiddenPreferences: ({ data }: { data?: unknown[] }) => ({
    loadingPreferences: false,
    items: data ?? [],
    hiddenCount: 0,
  }),
}));
vi.mock('~/components/Cards/ModelCardContext', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ModelCardContextProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useModelSaleBadges: () => ({}),
}));
vi.mock('~/hooks/useEngagedModelMembership', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useEngagedModelsPrefetch: () => undefined,
}));
vi.mock('~/components/Decorations/useSearchEventDecorations', () => ({
  useSearchEventDecorations: (_hits: unknown, items: unknown) => items,
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({}),
}));

import { ModelsHitList } from '~/pages/search/models';

describe('/search/models results', () => {
  test('ask the grid to mark their first row priority', async () => {
    grid.props = [];
    renderWithProviders(<ModelsHitList />);

    await vi.waitFor(() => expect(grid.props.length).toBeGreaterThan(0));
    const last = grid.props[grid.props.length - 1];
    // The results reached the grid (so this is the results render, not an empty state).
    expect((last.data as { id: number }[]).map((x) => x.id)).toEqual([1, 2, 3]);
    expect(last.firstRowPriority).toBe(true);
  });
});
