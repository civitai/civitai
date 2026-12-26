import { beforeEach, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';
import { page, userEvent } from 'vitest/browser';

// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

// The header search box mounts on every page, and most page views never touch it. The moderator
// benign lists it judges a query against must therefore be requested once the box is FOCUSED (or
// already holds text), not on mount.

const state = vi.hoisted(() => ({ benignEnabled: [] as boolean[] }));

vi.mock('~/hooks/useBenignPhrases', () => ({
  useBenignPhrases: ({ enabled = true }: { enabled?: boolean } = {}) => {
    state.benignEnabled.push(enabled);
    return { profanityWords: null, settled: false, strip: (text?: string) => text ?? '' };
  },
}));
// The module builds a Meili client at IMPORT time; faked so it can never send.
vi.mock('@meilisearch/instant-meilisearch', () => ({
  instantMeiliSearch: () => ({
    search: async (requests: readonly { params?: { query?: string } }[]) => ({
      results: requests.map((request) => ({
        hits: [],
        nbHits: 0,
        page: 0,
        nbPages: 0,
        hitsPerPage: 20,
        processingTimeMS: 0,
        query: request.params?.query ?? '',
        params: '',
        exhaustiveNbHits: true,
      })),
    }),
  }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return { ...actual, trpc: makeTrpcProxy({}) };
});
vi.mock('next/navigation', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, usePathname: () => '/models' };
});
vi.mock('~/providers/BrowsingSettingsAddonsProvider', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    BrowsingSettingsAddonsProvider: (props: { children: ReactNode }) => props.children,
    useBrowsingSettingsAddons: () => ({ settings: {} }),
  };
});
vi.mock('~/hooks/useCurrentUser', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, useCurrentUser: () => null };
});
vi.mock('~/components/TrackView/track.utils', () => ({
  useTrackEvent: () => ({ trackSearch: async () => null, trackAction: async () => null }),
}));
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', () => ({
  useApplyHiddenPreferences: ({ data }: { data?: unknown[] }) => ({ items: data ?? [] }),
}));
vi.mock('~/hooks/useCheckProfanity', () => ({
  useCheckProfanity: () => ({ hasProfanity: false, matches: [] }),
}));

const { ContainerProvider } = await import('~/components/ContainerProvider/ContainerProvider');
const { AutocompleteSearch } = await import('~/components/AutocompleteSearch/AutocompleteSearch');

beforeEach(() => {
  state.benignEnabled = [];
});

test('the header search requests the benign lists on focus, not on mount', async () => {
  renderWithProviders(
    <ContainerProvider containerName="main">
      <div style={{ width: 640, padding: 16 }}>
        <AutocompleteSearch />
      </div>
    </ContainerProvider>
  );
  await expect
    .element(page.getByRole('textbox', { name: 'Search category' }))
    .toHaveValue('Models');

  // Rendered, untouched: every render so far asked for the lists disabled.
  expect(state.benignEnabled.length).toBeGreaterThan(0);
  expect(state.benignEnabled).not.toContain(true);

  await userEvent.click(page.getByPlaceholder('Search Civitai'));
  await expect.poll(() => state.benignEnabled.at(-1)).toBe(true);
});
