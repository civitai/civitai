import { useQuery } from '@tanstack/react-query';
import React from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';
import { renderWithProviders } from '../../../../test/component-setup';
import type * as BrowsingLevelMod from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as ModelCardContextMod from '~/components/Cards/ModelCardContext';
import type * as ImageUtilsMod from '~/components/Image/image.utils';
import type * as ImagesProviderMod from '~/components/Image/Providers/ImagesProvider';
import type * as ModelUtilsMod from '~/components/Model/model.utils';
import type * as ReviewUtilsMod from '~/components/ResourceReview/resourceReview.utils';
import type * as TrpcMod from '~/utils/trpc';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { MyImagesSection } from './MyImagesSection';
import { UNTITLED_SONG } from '~/components/Music/SongCard';
import { songCardHeightForWidth } from '~/components/Music/song-card.constants';
import { MusicSection } from './MusicSection';
import { MyModelsSection } from './MyModelsSection';
import { OnSaleSection } from './OnSaleSection';
import { PopularModelsSection } from './PopularModelsSection';
import { RecentReviewsSection } from './RecentReviewsSection';
import { RecentSection } from './RecentSection';
import { ShowcaseSection } from './ShowcaseSection';

const h = vi.hoisted(() => ({
  items: [] as any[],
  renderBody: false,
  flags: {} as Record<string, boolean>,
  audioCount: 1,
  songQueries: [] as (boolean | undefined)[],
  imageFilters: [] as { types?: unknown }[],
  overviewGate: Promise.resolve() as Promise<unknown>,
}));
// A real react-query query, so a disabled one reports isLoading=false like production does.
function useFakeQuery(enabled?: boolean) {
  return useQuery({
    queryKey: ['profile-section', enabled],
    queryFn: async () => h.items,
    enabled,
  });
}

vi.mock('~/components/Model/model.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelUtilsMod>()),
  useDumbModelFilters: () => ({ filters: {} }),
  useQueryModels: (_filters: unknown, opts: { enabled?: boolean }) => {
    const q = useFakeQuery(opts.enabled);
    return { models: q.data ?? [], isLoading: q.isLoading, isRefetching: q.isRefetching };
  },
}));
vi.mock('~/components/Image/image.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageUtilsMod>()),
  useDumbImageFilters: () => ({ filters: {} }),
  useQueryImages: (filters: { types?: unknown }, opts: { enabled?: boolean }) => {
    h.imageFilters.push(filters);
    const q = useFakeQuery(opts.enabled);
    return { images: q.data ?? [], isLoading: q.isLoading, isRefetching: q.isRefetching };
  },
}));
vi.mock('~/components/ResourceReview/resourceReview.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof ReviewUtilsMod>()),
  useQueryResourceReview: (_filters: unknown, opts: { enabled?: boolean }) => {
    const q = useFakeQuery(opts.enabled);
    return { resourceReviews: q.data ?? [], isLoading: q.isLoading };
  },
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  trpc: makeTrpcProxy({
    'image.getEntitiesCoverImage': {
      useQuery: (_input: unknown, opts: { enabled?: boolean }) => useFakeQuery(opts.enabled),
    },
    // The song list reads one feed page; the section asks the cached overview whether to read it.
    'image.getInfinite': {
      useQuery: (_input: unknown, opts: { enabled?: boolean }) => {
        h.songQueries.push(opts.enabled);
        const q = useFakeQuery(opts.enabled);
        return { ...q, data: q.data ? { items: q.data } : undefined };
      },
    },
    'userProfile.overview': {
      useQuery: () =>
        useQuery({
          queryKey: ['profile-overview', h.audioCount],
          queryFn: async () => {
            await h.overviewGate;
            return { audioCount: h.audioCount };
          },
        }),
    },
  }),
}));
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', () => ({
  useApplyHiddenPreferences: ({ data }: { data: any[] }) => ({ items: data }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelMod>()),
  useBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/components/Cards/ModelCardContext', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelCardContextMod>()),
  ModelCardContextProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useModelSaleBadges: () => ({}),
}));
// The cards and grid are not under test; the section body is what must (not) show up.
// `renderBody` lets the View all cases below render the grid inside.
vi.mock('~/components/Profile/ProfileSection', () => ({
  ProfileSection: ({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) =>
    h.renderBody ? (
      <div data-testid="section-body">
        {action}
        {children}
      </div>
    ) : (
      <div data-testid="section-body" style={{ height: 120 }} />
    ),
  ProfileSectionPreview: () => <div data-testid="section-body" style={{ height: 120 }} />,
  ProfileSectionNoResults: () => null,
}));
vi.mock('~/components/Cards/ModelCard', () => ({
  ModelCard: () => <div data-testid="card" style={{ height: 200 }} />,
}));
vi.mock('~/components/Cards/ImageCard', () => ({
  ImageCard: () => <div data-testid="card" style={{ height: 200 }} />,
}));
vi.mock('~/components/Cards/GenericImageCard', () => ({ GenericImageCard: () => null }));
vi.mock('~/components/Image/Providers/ImagesProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof ImagesProviderMod>()),
  ImagesProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('~/components/HatTurf/TurfSummaryProvider', () => ({
  TurfSummaryProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const user = {
  id: 1,
  username: 'someone',
  profile: { showcaseItems: [{ entityId: 1, entityType: 'Model' }] },
} as any;

const model = { id: 1 };
const sections = [
  { name: 'MyModelsSection', Section: MyModelsSection, item: model },
  { name: 'PopularModelsSection', Section: PopularModelsSection, item: model },
  { name: 'OnSaleSection', Section: OnSaleSection, item: model },
  { name: 'MyImagesSection', Section: MyImagesSection, item: { id: 1 } },
  {
    name: 'RecentReviewsSection',
    Section: RecentReviewsSection,
    item: {
      id: 1,
      user: { id: 2 },
      recommended: true,
      createdAt: new Date(),
      model: { id: 1, name: 'm' },
      modelVersion: { id: 1 },
    },
  },
  {
    name: 'ShowcaseSection',
    Section: ShowcaseSection,
    item: { entityId: 1, entityType: 'Model', tags: [] },
  },
  {
    name: 'MusicSection',
    Section: MusicSection,
    item: { id: 1, type: 'audio' },
    flags: { music: true },
  },
];

let providerCount = 0;
// A fresh provider id per mount keeps one test's cached size from leaking into the next.
const mount = (Section: React.ComponentType<any>, providerId: string, top: number, u = user) =>
  renderWithProviders(
    <FeatureFlagsProvider flags={h.flags as FeatureAccess}>
      <IntersectionObserverProvider id={providerId}>
        <div data-testid="host" style={{ position: 'absolute', top, left: 0, width: 600 }}>
          <Section user={u} />
        </div>
      </IntersectionObserverProvider>
    </FeatureFlagsProvider>
  );

const host = () => document.querySelector<HTMLElement>('[data-testid="host"]')!;
const settle = () => new Promise((r) => setTimeout(r, 300));

beforeEach(() => {
  h.items = [];
  h.renderBody = false;
  h.flags = {};
  h.audioCount = 1;
  h.songQueries = [];
  h.imageFilters = [];
  h.overviewGate = Promise.resolve();
});

// First visit renders at once (no cached size) and, being far below the fold, is reported out of
// view, which caches its height. Remounting is the client-side navigation back: inView starts false.
async function visitThenReturn(
  Section: React.ComponentType<any>,
  items: any[],
  returnItems: any[],
  returnUser = user
) {
  const providerId = `seed-${providerCount++}`;
  h.items = items;
  const first = await mount(Section, providerId, 20000);
  await expect
    .poll(() => (host().firstElementChild as HTMLElement | null)?.style.height, { timeout: 5000 })
    .toBeTruthy();
  await first.unmount();

  h.items = returnItems;
  await mount(Section, providerId, 20000, returnUser);
}

describe.each(sections)('$name', ({ Section, item, flags }) => {
  beforeEach(() => {
    h.flags = flags ?? {};
  });

  test('a section that was scrolled away earlier still mounts its observed wrapper, then loads on return', async () => {
    await visitThenReturn(Section, [item], [item]);
    await expect.poll(() => host().firstElementChild, { timeout: 2000 }).not.toBeNull();
    expect(host().querySelector('[data-testid="section-body"]')).toBeNull();

    host().style.top = '0px';
    await expect
      .poll(() => host().querySelector('[data-testid="section-body"]'), { timeout: 5000 })
      .not.toBeNull();
  });

  test('a returning section whose data has since emptied collapses once it is in view', async () => {
    await visitThenReturn(Section, [item], []);
    await expect.poll(() => host().firstElementChild, { timeout: 2000 }).not.toBeNull();

    host().style.top = '0px';
    await expect.poll(() => host().firstElementChild, { timeout: 5000 }).toBeNull();
  });

  test('visible with data renders the section', async () => {
    h.items = [item];
    await mount(Section, `visible-${providerCount++}`, 0);
    await expect
      .poll(() => host().querySelector('[data-testid="section-body"]'), { timeout: 5000 })
      .not.toBeNull();
  });

  test('visible with no data renders nothing', async () => {
    h.items = [];
    await mount(Section, `empty-${providerCount++}`, 0);
    await settle();
    expect(host().firstElementChild).toBeNull();
  });
});

test('ShowcaseSection with nothing to showcase renders nothing even with a cached size', async () => {
  const emptyUser = { ...user, profile: { showcaseItems: [] } };
  await visitThenReturn(ShowcaseSection, [sections[5].item], [], emptyUser);
  await settle();
  expect(host().firstElementChild).toBeNull();
});

// The shelves clip to two rows on a wide screen; View all unfolds what the clip hides.
describe.each(sections.slice(0, 4))('$name with more items than its rows show', ({ Section }) => {
  const shown = () =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="card"]')].filter(
      (c) => getComputedStyle(c).visibility !== 'hidden'
    ).length;

  test('offers View all, which unfolds every item in place and folds back', async () => {
    h.renderBody = true;
    h.items = Array.from({ length: 13 }, (_, i) => ({ id: i + 1 }));
    const screen = await renderWithProviders(
      <IntersectionObserverProvider id={`view-all-${providerCount++}`}>
        <div style={{ width: 1440 }}>
          <Section user={user} />
        </div>
      </IntersectionObserverProvider>
    );
    await expect.poll(shown, { timeout: 5000 }).toBeGreaterThan(0);
    await expect.poll(shown).toBeLessThan(13);

    await screen.getByRole('button', { name: 'View all 13' }).click();
    await expect.poll(shown).toBe(13);

    await screen.getByRole('button', { name: 'Show less' }).click();
    await expect.poll(shown).toBeLessThan(13);
  });
});

describe.each([
  ['MyImagesSection', MyImagesSection],
  ['RecentSection', RecentSection],
] as const)('%s', (name, Section) => {
  test('asks for images and videos only, leaving songs to the Music section', async () => {
    await mount(Section, `${name}-types-${providerCount++}`, 0);
    await expect.poll(() => h.imageFilters.length).toBeGreaterThan(0);
    for (const filters of h.imageFilters) expect(filters.types).toEqual(['image', 'video']);
  });
});

describe('MusicSection', () => {
  test('renders nothing and reads no songs without the music flag', async () => {
    h.items = [{ id: 1, type: 'audio' }];
    await mount(MusicSection, `music-off-${providerCount++}`, 0);
    await settle();
    expect(host().firstElementChild).toBeNull();
    expect(h.songQueries.some(Boolean)).toBe(false);
  });

  test('renders nothing and reads no songs for a creator with none', async () => {
    h.flags = { music: true };
    h.audioCount = 0;
    h.items = [{ id: 1, type: 'audio' }];
    await mount(MusicSection, `music-none-${providerCount++}`, 0);
    await settle();
    expect(host().firstElementChild).toBeNull();
    expect(h.songQueries.some(Boolean)).toBe(false);
  });

  test("shows one row of the creator's newest songs, with View all songs to the Music tab", async () => {
    h.flags = { music: true };
    h.renderBody = true;
    h.items = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, type: 'audio', user: user }));
    const screen = await mount(MusicSection, `music-body-${providerCount++}`, 0);
    await expect.element(screen.getByText(UNTITLED_SONG).first()).toBeVisible();
    // One row: the 600px host fits two columns of at least 240px; the third card is hidden.
    const shown = () =>
      screen
        .getByText(UNTITLED_SONG)
        .elements()
        .filter((el) => getComputedStyle(el).visibility !== 'hidden');
    await expect.poll(() => shown().length).toBe(2);
    // Each card is as tall as a song card as wide as its cell.
    const cell = shown()[0].closest('[data-song-cell]') as HTMLElement;
    await expect
      .poll(() => (cell.firstElementChild as HTMLElement).getBoundingClientRect().height)
      .toBe(songCardHeightForWidth(cell.getBoundingClientRect().width));
    expect(
      screen.getByRole('link', { name: 'View all songs' }).element().getAttribute('href')
    ).toBe('/user/someone/music');
  });

  test('waits for the overview, then shows the songs', async () => {
    h.flags = { music: true };
    h.renderBody = true;
    h.items = [{ id: 1, type: 'audio', user: user }];
    let release!: () => void;
    h.overviewGate = new Promise<void>((r) => (release = r));
    const screen = await mount(MusicSection, `music-pending-${providerCount++}`, 0);
    await settle();
    expect(host().firstElementChild).not.toBeNull();
    release();
    await expect.element(screen.getByText(UNTITLED_SONG)).toBeVisible();
  });
});
