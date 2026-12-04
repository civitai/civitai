import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';
import { page, userEvent } from 'vitest/browser';
import type * as BrowserSettingsModule from '~/providers/BrowserSettingsProvider';

// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

const state = vi.hoisted(() => ({
  music: true,
  signedIn: true,
  meiliIndexes: [] as string[],
  songSearches: [] as { query: string }[],
  hiddenUsers: [] as { id: number; username: string }[],
}));

vi.mock('next/navigation', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, usePathname: () => '/models' };
});
// The module builds a Meili client at IMPORT time; faked so it can never send.
vi.mock('@meilisearch/instant-meilisearch', () => ({
  instantMeiliSearch: () => ({
    search: async (requests: readonly { indexName: string; params?: { query?: string } }[]) => {
      for (const request of requests) state.meiliIndexes.push(request.indexName);
      return {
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
      };
    },
  }),
}));
const song = (id: number, userId: number, username: string) => ({
  id,
  title: `Night Drive ${id}`,
  user: { id: userId, username },
  duration: 180,
  nsfwLevel: 1,
  tagIds: [],
});
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return {
    ...actual,
    trpc: makeTrpcProxy({
      'hiddenPreferences.getHidden': {
        useQuery: () => ({
          data: {
            hiddenUsers: state.hiddenUsers,
            blockedUsers: [],
            blockedByUsers: [],
            hiddenTags: [],
            hiddenImages: [],
            hiddenModels: [],
          },
          isLoading: false,
        }),
      },
    }),
    trpcVanilla: new Proxy(actual.trpcVanilla as object, {
      get: (target, key) =>
        key === 'image'
          ? {
              searchSongsAsYouType: {
                query: async (input: { query: string }) => {
                  state.songSearches.push(input);
                  const hits = [song(1, 8, 'hiddencreator'), song(2, 9, 'composer')];
                  return { ids: hits.map((hit) => hit.id), hits };
                },
              },
            }
          : Reflect.get(target, key),
    }),
  };
});
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useFeatureFlags: () =>
      new Proxy({}, { get: (_, key) => (key === 'music' ? state.music : key !== 'feedSearch') }),
  };
});
vi.mock('~/providers/BrowsingSettingsAddonsProvider', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    BrowsingSettingsAddonsProvider: (props: { children: ReactNode }) => props.children,
    useBrowsingSettingsAddons: () => ({ settings: {} }),
  };
});
// HiddenPreferencesProvider reads `disableHidden` from the browsing settings store.
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsModule>()),
  useBrowsingSettings: <T,>(selector: (state: { disableHidden: boolean }) => T) =>
    selector({ disableHidden: false }),
}));
vi.mock('~/hooks/useCurrentUser', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useCurrentUser: () => (state.signedIn ? { id: 99, username: 'listener' } : null),
  };
});
vi.mock('~/components/TrackView/track.utils', () => ({
  useTrackEvent: () => ({ trackSearch: async () => null, trackAction: async () => null }),
}));
vi.mock('~/hooks/useCheckProfanity', () => ({
  useCheckProfanity: () => ({ hasProfanity: false, matches: [] }),
}));

const { default: Router } = await import('next/router');
const { ContainerProvider } = await import('~/components/ContainerProvider/ContainerProvider');
const { HiddenPreferencesProvider } = await import(
  '~/components/HiddenPreferences/HiddenPreferencesProvider'
);
const { AutocompleteSearch } = await import('~/components/AutocompleteSearch/AutocompleteSearch');

const push = vi.mocked(Router.push);
const category = () => page.getByRole('textbox', { name: 'Search category' });

beforeEach(() => {
  state.music = true;
  state.signedIn = true;
  state.meiliIndexes = [];
  state.songSearches = [];
  state.hiddenUsers = [];
  push.mockClear();
});

function renderBar() {
  renderWithProviders(
    <ContainerProvider containerName="main">
      <HiddenPreferencesProvider>
        <div style={{ width: 640, padding: 16 }}>
          <AutocompleteSearch />
        </div>
      </HiddenPreferencesProvider>
    </ContainerProvider>
  );
}

async function searchSongs(text: string) {
  renderBar();
  await expect.element(category()).toHaveValue('Models');
  await userEvent.click(category());
  await userEvent.click(page.getByRole('option', { name: 'Songs' }));
  await expect.element(category()).toHaveValue('Songs');
  const input = page.getByPlaceholder('Search Civitai');
  await userEvent.click(input);
  await userEvent.type(input, text);
}

describe('Songs in the search bar', () => {
  test('finds a song by its title and opens it, without asking Meilisearch for songs', async () => {
    await searchSongs('night drive');
    await expect.element(page.getByText('Night Drive 2')).toBeVisible();
    expect(state.songSearches.at(-1)).toMatchObject({ query: 'night drive' });
    expect(state.meiliIndexes).not.toContain('songs_v1');

    await userEvent.click(page.getByText('Night Drive 2'));
    await expect.poll(() => push.mock.calls.length).toBe(1);
    expect(push.mock.calls[0][0]).toBe('/images/2');
  });

  test("leaves out a hidden creator's song, and keeps the other creator's", async () => {
    state.hiddenUsers = [{ id: 8, username: 'hiddencreator' }];
    await searchSongs('night drive');
    await expect.element(page.getByText('Night Drive 2')).toBeVisible();
    expect(page.getByText('Night Drive 1').elements()).toHaveLength(0);
  });

  test.each([
    ['signed in', true],
    ['signed out', false],
  ])('is not offered without the music flag, %s', async (_, signedIn) => {
    state.music = false;
    state.signedIn = signedIn;
    renderBar();
    await userEvent.click(category());
    // Control: the selector's list is open.
    await expect.element(page.getByRole('option', { name: 'Comics' })).toBeVisible();
    expect(page.getByRole('option', { name: 'Songs' }).elements()).toHaveLength(0);
  });
});
