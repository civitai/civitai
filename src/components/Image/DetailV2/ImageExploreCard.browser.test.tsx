import { TRPCClientError } from '@trpc/client';
import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, type ScriptedAnswer } from '../../../../test/scriptedTrpcNetwork';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ImageExploreCard } from '~/components/Image/DetailV2/ImageExploreCard';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { FiltersProvider } from '~/providers/FiltersProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { EMPTY_HIDDEN_CACHE } from '~/shared/hidden-preferences/compact';

const IMAGE_ID = 100;
const VIEWER = 1;
const PG = 1;
const X = 16;
const ALL_LEVELS = 31;
const HIDDEN_TAG = 500;

const cover = (id: number, nsfwLevel = PG, tagIds: number[] = []) => ({
  id,
  url: `cover-${id}.jpg`,
  name: null,
  type: 'image',
  width: 512,
  height: 512,
  hash: null,
  metadata: {},
  nsfwLevel,
  userId: 7,
  poi: false,
  minor: false,
  tagIds,
});
const collection = (
  id: number,
  { userId = 7, image = cover(1000 + id) as ReturnType<typeof cover> | null } = {}
) => ({
  id,
  name: `Collection ${id}`,
  nsfwLevel: PG,
  itemCount: id * 10,
  user: { id: userId, username: `owner${userId}` },
  image,
});

let collections: unknown = [];
let similar: unknown = [];
let gallery: Record<string, unknown> | null = null;
let hidden = EMPTY_HIDDEN_CACHE as unknown;
let calls: { path: string; input: unknown }[] = [];

const closedGallery = { render: false, hasEntries: false, open: false, ownerId: 7 };

const answer: ScriptedAnswer = (path, input) => {
  calls.push({ path, input });
  if (path === 'collection.getPublicByImage') return collections;
  if (path === 'placement.getRemixGalleryVisibility') return gallery ?? closedGallery;
  if (path === 'hiddenPreferences.getHidden') return hidden;
  if (path === 'system.getBrowsingSettingAddons') return [];
  if (path === 'image.getSimilar') return similar;
  return undefined;
};

type Anchor = { type: 'image' | 'video'; poi?: boolean; minor?: boolean; ingestion?: string };
const IMAGE_ANCHOR: Anchor = { type: 'image', ingestion: 'Scanned' };

function render({
  isSong = false,
  blur = false,
  width = 450,
  flags = {} as Record<string, boolean>,
  anchor = IMAGE_ANCHOR,
  isModerator = false,
} = {}) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider
        flags={{ canViewNsfw: true, remixGallery: true, ...flags } as unknown as FeatureAccess}
      >
        <FiltersProvider>
          <BrowserSettingsProvider>
            <HiddenPreferencesProvider>
              <IntersectionObserverProvider>
                {/* As in ImageDetail2: the sidebar's level follows this (PG) image. */}
                <BrowsingLevelProvider browsingLevel={PG}>
                  <BrowsingSettingsAddonsProvider>
                    <div style={{ width }}>
                      <ImageExploreCard
                        imageId={IMAGE_ID}
                        isSong={isSong}
                        anchor={anchor as never}
                      />
                    </div>
                  </BrowsingSettingsAddonsProvider>
                </BrowsingLevelProvider>
              </IntersectionObserverProvider>
            </HiddenPreferencesProvider>
          </BrowserSettingsProvider>
        </FiltersProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    {
      user: {
        id: VIEWER,
        isModerator,
        settings: { showNsfw: true, browsingLevel: ALL_LEVELS, blurNsfw: blur } as never,
      },
    }
  );
}

const title = () => page.getByText('More like this');
const rows = () => [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/collections/"]')];
const tab = (name: string) => page.getByRole('tab', { name });
const settle = async () => {
  await expect
    .poll(() =>
      ['collection.getPublicByImage', 'placement.getRemixGalleryVisibility'].every((path) =>
        calls.some((call) => call.path === path)
      )
    )
    .toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 300));
};

beforeEach(() => {
  collections = [collection(3), collection(2), collection(1)];
  similar = [cover(201), cover(202), cover(203)];
  gallery = null;
  hidden = EMPTY_HIDDEN_CACHE;
  calls = [];
  window.localStorage.clear();
});

describe('"More like this" on an image', () => {
  test('at phone width: lists each collection with its owner and size, linking to it', async () => {
    render({ width: 375 });
    await expect.element(title()).toBeVisible();
    expect(rows().map((row) => row.getAttribute('href'))).toEqual([
      '/collections/3',
      '/collections/2',
      '/collections/1',
    ]);
    expect(rows()[0].textContent).toContain('Collection 3');
    expect(rows()[0].textContent).toContain('by owner7 · 30 items');
    expect(tab('Remixes').query()).toBeNull();
  });

  test("asks at the viewer's own level, not the PG image's", async () => {
    render();
    await settle();
    const input = calls.find((call) => call.path === 'collection.getPublicByImage')?.input;
    expect(input).toMatchObject({ imageId: IMAGE_ID, browsingLevel: ALL_LEVELS });
  });

  test('drops a collection by an owner the viewer hid, and a cover with a tag they hid', async () => {
    collections = [
      collection(3, { userId: 666 }),
      collection(2, { image: cover(2002, PG, [HIDDEN_TAG]) }),
      collection(1),
    ];
    hidden = {
      ...(EMPTY_HIDDEN_CACHE as object),
      hiddenUsers: [{ id: 666, username: 'hidden' }],
      hiddenTags: [{ id: HIDDEN_TAG, name: 'hidden tag', hidden: true }],
    };
    render();
    await expect.element(title()).toBeVisible();
    await expect
      .poll(() => rows().map((row) => row.getAttribute('href')))
      .toEqual(['/collections/2', '/collections/1']);
    // Covers paint once in view: wait for the kept one, then the dropped one cannot be pending.
    await expect.poll(() => rows()[1]?.querySelector('img')).toBeTruthy();
    expect(rows()[0].querySelector('img')).toBeNull();
  });

  test('blurs an X cover for a viewer who blurs mature content', async () => {
    collections = [collection(1, { image: cover(1001, X) })];
    render({ blur: true });
    await expect.element(title()).toBeVisible();
    await expect.poll(() => rows()[0]?.querySelector('[class*="blurred"]')).toBeTruthy();
  });

  test('renders nothing with no collections and no remix gallery', async () => {
    collections = [];
    render();
    await settle();
    expect(title().query()).toBeNull();
  });

  test('a failed collections read hides only that tab', async () => {
    collections = new Error('INTERNAL_SERVER_ERROR');
    gallery = { ...closedGallery, render: true, open: true, ownerId: 7 };
    render();
    await expect.element(tab('Remixes')).toBeVisible();
    expect(tab('In collections').query()).toBeNull();
    expect(document.body.textContent).toContain('Get your remix seen here');
  });

  test("the Remixes tab is today's gallery, the owner's manage button included", async () => {
    collections = [];
    gallery = { ...closedGallery, render: true, open: true, ownerId: VIEWER, pendingCount: 2 };
    render();
    await expect.element(tab('Remixes')).toBeVisible();
    await expect.element(page.getByRole('button', { name: '2 waiting' })).toBeVisible();
    expect(document.body.textContent).toContain('Your gallery is open');
    // In the tab row, beside the tabs, not inside the panel.
    const manage = page.getByRole('button', { name: '2 waiting' }).element();
    expect(page.getByRole('tablist').element().parentElement?.contains(manage)).toBe(true);
    expect(manage.closest('[role="tabpanel"]')).toBeNull();
  });

  test('opens on In collections when it has rows, beside Remixes', async () => {
    gallery = { ...closedGallery, render: true, open: true };
    render();
    await expect.element(tab('Remixes')).toBeVisible();
    await expect.element(tab('In collections')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Remixes').element().getAttribute('aria-selected')).toBe('false');
  });

  test('never shows Remixes on a song', async () => {
    collections = [];
    gallery = { ...closedGallery, render: true, open: true };
    render({ isSong: true });
    await settle();
    expect(title().query()).toBeNull();
  });
});

describe('the Similar tab', () => {
  const SIMILAR = { imageDetailSidebarV2: true };
  const similarReads = () => calls.filter((call) => call.path === 'image.getSimilar');
  const tiles = () => [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/images/"]')];

  test('is listed first and sends nothing until clicked; In collections opens', async () => {
    render({ flags: SIMILAR, isModerator: true });
    await expect.element(tab('Similar')).toBeVisible();
    await expect.element(tab('In collections')).toHaveAttribute('aria-selected', 'true');
    expect(
      page
        .getByRole('tab')
        .elements()
        .map((el) => el.textContent)
    ).toEqual(['Similar', 'In collections']);
    await settle();
    expect(similarReads()).toHaveLength(0);
  });

  test('with nothing else to show, no panel opens and nothing is sent', async () => {
    collections = [];
    render({ flags: SIMILAR, isModerator: true });
    await expect.element(tab('Similar')).toBeVisible();
    await settle();
    expect(tab('Similar').element().getAttribute('aria-selected')).toBe('false');
    expect(similarReads()).toHaveLength(0);
  });

  test('while the other reads are pending, nothing is sent', async () => {
    collections = undefined;
    render({ flags: SIMILAR, isModerator: true });
    await expect.element(tab('Similar')).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(similarReads()).toHaveLength(0);
  });

  test("a click reads 8 similar images at the viewer's level and links each tile", async () => {
    render({ flags: { ...SIMILAR, imageSearch: true, moreLikeThis: true }, isModerator: true });
    await tab('Similar').click();
    await expect.poll(() => tiles().length).toBe(3);
    expect(similarReads()).toHaveLength(1);
    // The hover card's level (the viewer's, with the feed cap), so the two share a cache entry.
    expect(similarReads()[0].input).toEqual({ imageId: IMAGE_ID, browsingLevel: ALL_LEVELS });
    expect(tiles().map((tile) => tile.getAttribute('href'))).toEqual([
      '/images/201',
      '/images/202',
      '/images/203',
    ]);
    expect(
      page.getByRole('link', { name: 'Search all similar' }).element().getAttribute('href')
    ).toBe(`/search/images?similarTo=${IMAGE_ID}`);
  });

  test('no "Search all similar" without image search', async () => {
    render({ flags: { ...SIMILAR, moreLikeThis: true }, isModerator: true });
    await tab('Similar').click();
    await expect.poll(() => tiles().length).toBe(3);
    expect(page.getByRole('link', { name: 'Search all similar' }).query()).toBeNull();
  });

  test('a pick is not remembered: the next card opens on In collections, with no read', async () => {
    const first = await render({ flags: SIMILAR, isModerator: true });
    await tab('Similar').click();
    await expect.poll(() => similarReads().length).toBe(1);
    await first.unmount();
    calls = [];

    render({ flags: SIMILAR, isModerator: true });
    await expect.element(tab('In collections')).toHaveAttribute('aria-selected', 'true');
    await settle();
    expect(similarReads()).toHaveLength(0);
  });

  // Moderators only until the search owner signs off on its load.
  test('is absent for a viewer who is not a moderator', async () => {
    render({ flags: SIMILAR });
    await expect.element(tab('In collections')).toBeVisible();
    expect(tab('Similar').query()).toBeNull();
  });

  test.each([
    ['the flag is off', {}, IMAGE_ANCHOR],
    ['it is a video', SIMILAR, { ...IMAGE_ANCHOR, type: 'video' as const }],
    ['it is a POI image', SIMILAR, { ...IMAGE_ANCHOR, poi: true }],
    ['it is a minor-flagged image', SIMILAR, { ...IMAGE_ANCHOR, minor: true }],
    ['it is not scanned', SIMILAR, { ...IMAGE_ANCHOR, ingestion: 'Pending' }],
  ])('is absent when %s', async (_, flags, anchor) => {
    render({ flags, anchor, isModerator: true });
    await expect.element(tab('In collections')).toBeVisible();
    expect(tab('Similar').query()).toBeNull();
  });

  test('a failed read shows the error with "Try again"', async () => {
    similar = new Error('INTERNAL_SERVER_ERROR');
    render({ flags: SIMILAR, isModerator: true });
    await tab('Similar').click();
    await expect.element(page.getByText('Similar images are unavailable.')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  test('a rate-limited read shows a pause, not an error', async () => {
    similar = TRPCClientError.from({
      error: {
        message: 'Too many requests',
        code: -32029,
        data: { code: 'TOO_MANY_REQUESTS', httpStatus: 429 },
      },
    });
    render({ flags: SIMILAR, isModerator: true });
    await tab('Similar').click();
    await expect.element(page.getByText(/Too many searches just now/)).toBeVisible();
    expect(page.getByText('Similar images are unavailable.').query()).toBeNull();
  });
});
