import { generateJSON } from '@tiptap/html';
import { useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';
import type * as TrpcModule from '~/utils/trpc';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type * as BrowserSettingsModule from '~/providers/BrowserSettingsProvider';
import type * as AddonsModule from '~/providers/BrowsingSettingsAddonsProvider';
import type * as RoutedDialogLinkModule from '~/components/Dialog/RoutedDialogLink';
import type * as EdgeMediaModule from '~/components/EdgeMedia/EdgeMedia';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { tiptapExtensions } from '~/shared/tiptap/extensions';
import { NsfwLevel } from '~/server/common/enums';
import { Flags } from '~/shared/utils/flags';
import {
  allBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

// Stand-in feed endpoint: a row comes back only when its rating intersects the requested level.
// The query hooks and browsing-level providers are real; settings, flags, the user, hidden
// preferences and the cards are stubbed.
const mocks = vi.hoisted(() => {
  const rows = {
    model: [
      { id: 1, name: 'Safe model', nsfwLevel: 1, images: [{ id: 101, url: 'safe-cover.jpg' }] },
      { id: 2, name: 'Spicy model', nsfwLevel: 16, images: [{ id: 102, url: 'mature-cover.jpg' }] },
      { id: 4, name: 'Other model', nsfwLevel: 1, images: [{ id: 104, url: 'other-cover.jpg' }] },
      {
        id: 5,
        name: 'Versioned model',
        nsfwLevel: 1,
        images: [{ id: 105, url: 'latest-cover.jpg' }],
        // What the feed returns when narrowed to one version with `modelVersionIds`.
        asVersion: {
          50: { name: 'Versioned model (old)', images: [{ id: 150, url: 'old-cover.jpg' }] },
        } as Record<number, { name: string; images: { id: number; url: string }[] }>,
      },
    ],
    image: [
      { id: 7, name: 'Safe image', nsfwLevel: 1, url: 'safe-image.jpg' },
      { id: 8, name: 'Spicy image', nsfwLevel: 16, url: 'mature-image.jpg' },
      { id: 14, name: 'Spicy song', nsfwLevel: 16, url: 'mature-song.mp3', type: 'audio' },
      { id: 9, name: 'Safe video', nsfwLevel: 1, url: 'safe-video.mp4', type: 'video' },
      {
        id: 12,
        name: 'Portrait video',
        nsfwLevel: 1,
        url: 'portrait.mp4',
        type: 'video',
        width: 1080,
        height: 1920,
      },
      { id: 13, name: 'Landscape image', nsfwLevel: 1, url: 'wide.jpg', width: 1920, height: 1080 },
    ],
  };
  const state = {
    level: 1,
    showNsfw: true,
    canViewNsfw: true,
    user: { id: 9 } as { id: number } | null,
    inView: true,
    server: 'ok' as 'ok' | 'fail',
    availability: 'ok' as 'ok' | 'fail',
  };
  const requests: { type: 'model' | 'image'; ids: number[]; browsingLevel: number }[] = [];
  const availabilityRequests: { modelIds: number[]; imageIds: number[] }[] = [];
  return { rows, state, requests, availabilityRequests };
});

function fakeFeed(type: 'model' | 'image') {
  return function useInfiniteQuery(
    input: { ids: number[]; browsingLevel: number; modelVersionIds?: number[] },
    opts?: { enabled?: boolean }
  ) {
    return useQuery({
      queryKey: [type, input],
      enabled: opts?.enabled ?? true,
      queryFn: async () => {
        mocks.requests.push({ type, ids: input.ids, browsingLevel: input.browsingLevel });
        if (mocks.state.server === 'fail') throw new Error('feed down');
        const items = mocks.rows[type]
          .filter(
            (row) =>
              input.ids.includes(row.id) && Flags.intersects(row.nsfwLevel, input.browsingLevel)
          )
          .map((row) => {
            const asVersion = (row as { asVersion?: Record<number, object> }).asVersion;
            const version = input.modelVersionIds?.map((v) => asVersion?.[v]).find(Boolean);
            return version ? { ...row, ...version } : row;
          });
        return { pages: [{ items, nextCursor: undefined }], pageParams: [undefined] };
      },
    });
  };
}

// Stand-in for content.getEmbedAvailability: booleans only, capped as the server caps the request
// (signed in on a site without mature content: PG and PG-13).
function useFakeAvailability(
  input: { modelIds: number[]; imageIds: number[]; browsingLevel: number },
  opts?: { enabled?: boolean }
) {
  return useQuery({
    queryKey: ['availability', input],
    enabled: opts?.enabled ?? true,
    queryFn: async () => {
      mocks.availabilityRequests.push({ modelIds: input.modelIds, imageIds: input.imageIds });
      if (mocks.state.availability === 'fail') throw new Error('rate limited');
      const cap = mocks.state.canViewNsfw ? allBrowsingLevelsFlag : sfwBrowsingLevelsFlag;
      const answer = (type: 'model' | 'image', ids: number[]) =>
        ids.map((id) => {
          const row = mocks.rows[type].find(
            (r) => r.id === id && Flags.intersects(r.nsfwLevel, cap)
          );
          const available = !!row && Flags.intersects(row.nsfwLevel, input.browsingLevel);
          return { id, available, aboveViewerLevel: !!row && !available };
        });
      return { models: answer('model', input.modelIds), images: answer('image', input.imageIds) };
    },
  });
}

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy(
    {
      'model.getAll': { useInfiniteQuery: fakeFeed('model') },
      'image.getInfinite': { useInfiniteQuery: fakeFeed('image') },
      'content.getEmbedAvailability': { useQuery: useFakeAvailability },
    },
    // useQueryModels writes back to this cache when a request fails.
    { useUtils: () => ({ model: { getAll: { setInfiniteData: () => undefined } } }) }
  ),
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => mocks.state.user }));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ canViewNsfw: mocks.state.canViewNsfw }),
}));
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsModule>()),
  useBrowsingSettings: (selector: (s: unknown) => unknown) =>
    selector({
      showNsfw: mocks.state.showNsfw,
      browsingLevel: mocks.state.level,
      blurNsfw: true,
    }),
}));
vi.mock('~/providers/BrowsingSettingsAddonsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AddonsModule>()),
  useBrowsingSettingsAddons: () => ({ settings: {} }),
}));
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', () => ({
  useApplyHiddenPreferences: ({ data }: { data?: unknown[] }) => ({
    items: data ?? [],
    loadingPreferences: false,
    hiddenCount: 0,
  }),
}));
vi.mock('~/hooks/useInView', () => ({
  useInView: () => ({ ref: { current: null }, inView: mocks.state.inView }),
}));
vi.mock('~/components/Image/Providers/ImagesProvider', () => ({
  ImagesProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useImagesContext: () => ({ getImages: () => [] }),
}));
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<typeof RoutedDialogLinkModule>()),
  RoutedDialogLink: ({
    children,
    state,
  }: {
    children: React.ReactNode;
    state: { imageId: number };
  }) => (
    <a data-testid="open-image" href={`/images/${state.imageId}`}>
      {children}
    </a>
  ),
}));
vi.mock('~/components/EdgeMedia/EdgeMedia', async (importOriginal) => ({
  ...(await importOriginal<typeof EdgeMediaModule>()),
  EdgeMedia2: ({
    src,
    type,
    html5Controls,
  }: {
    src: string;
    type: string;
    html5Controls?: boolean;
  }) =>
    type === 'video' ? <video src={src} controls={html5Controls} /> : <img src={src} alt="" />,
}));
// Stand-in cards that show media only when the browsing level covers it. The real cards blur via
// ImageGuard2's blurLevels instead, so these prove Show raises the level for one card, not that
// the real cover appears unblurred.
async function levelGate() {
  const { useBrowsingLevelDebounced } = await import(
    '~/components/BrowsingLevel/BrowsingLevelProvider'
  );
  return function useMedia(nsfwLevel: number, url: string) {
    const level = useBrowsingLevelDebounced();
    return Flags.intersects(nsfwLevel, level) ? <img src={url} alt="" /> : null;
  };
}
// The song card has its own suite; here only whether it is mounted matters.
vi.mock('~/components/CivitaiEmbed/CivitaiEmbedSong', () => ({
  CivitaiEmbedSong: () => <button>Play</button>,
}));
vi.mock('~/components/Cards/ModelCard', async () => {
  const useMedia = await levelGate();
  return {
    ModelCard: function ModelCard({ data }: { data: (typeof mocks.rows.model)[number] }) {
      return (
        <div data-testid="model-card">
          {useMedia(data.nsfwLevel, data.images[0].url)}
          {data.name}
        </div>
      );
    },
  };
});
vi.mock('~/components/Cards/ImageCard', async () => {
  const useMedia = await levelGate();
  return {
    ImageCard: function ImageCard({
      data,
      playInPlace,
    }: {
      data: (typeof mocks.rows.image)[number];
      playInPlace?: boolean;
    }) {
      return (
        <div data-testid="image-card" data-play-in-place={playInPlace ? 'true' : undefined}>
          {useMedia(data.nsfwLevel, data.url)}
        </div>
      );
    },
  };
});

// The full-width view's guard, gated on the browsing level the same way as the stand-in cards.
vi.mock('~/components/ImageGuard/ImageGuard2', async () => {
  const { useBrowsingLevelDebounced } = await import(
    '~/components/BrowsingLevel/BrowsingLevelProvider'
  );
  function ImageGuard2({
    image,
    children,
  }: {
    image: { nsfwLevel: number };
    children: (show: boolean) => React.ReactElement;
  }) {
    const level = useBrowsingLevelDebounced();
    return children(Flags.intersects(image.nsfwLevel, level));
  }
  ImageGuard2.BlurToggle = function BlurToggle() {
    return null;
  };
  return { ImageGuard2 };
});

const { RenderRichText } = await import('~/components/RichTextEditor/RenderRichText');

const link = (type: 'model' | 'image', id: number, versionId?: number) =>
  `<a href="/${type}s/${id}" data-entity="${type}" data-id="${id}"${
    versionId ? ` data-version-id="${versionId}"` : ''
  }>x</a>`;
const article = (...blocks: string[][]) =>
  generateJSON(
    blocks.map((links) => `<div data-type="civitaiEmbed">${links.join('')}</div>`).join(''),
    tiptapExtensions
  );

function renderArticle(content: Record<string, unknown>) {
  return renderWithProviders(
    <BrowsingLevelProvider>
      <div data-testid="host">
        <RenderRichText content={content} />
      </div>
    </BrowsingLevelProvider>
  );
}
const host = () => document.querySelector('[data-testid="host"]') as HTMLElement;
// Waits for every card to leave its skeleton, so a wrong state fails on what it shows rather
// than as a timeout waiting for the right one.
const settled = () =>
  vi.waitFor(() => {
    expect(host().querySelectorAll('[data-testid="civitai-embed-item"]').length).toBeGreaterThan(0);
    expect(host().querySelector('.mantine-Skeleton-root')).toBeNull();
  });

beforeEach(() => {
  Object.assign(mocks.state, {
    level: NsfwLevel.PG,
    showNsfw: true,
    canViewNsfw: true,
    user: { id: 9 },
    inView: true,
    server: 'ok',
    availability: 'ok',
  });
  mocks.requests.length = 0;
  mocks.availabilityRequests.length = 0;
});

describe('Civitai cards in an article', () => {
  test('N cards across blocks make one request per type, at the viewer level', async () => {
    renderArticle(
      article([link('model', 1), link('model', 4), link('image', 7)], [link('model', 1)])
    );

    await expect.element(page.getByTestId('image-card')).toBeInTheDocument();
    await vi.waitFor(() => expect(page.getByTestId('model-card').elements()).toHaveLength(3));
    expect(mocks.requests).toEqual([
      { type: 'model', ids: [1, 4], browsingLevel: NsfwLevel.PG },
      { type: 'image', ids: [7], browsingLevel: NsfwLevel.PG },
    ]);
  });

  test('a card that links an older version shows that version, not the latest', async () => {
    renderArticle(article([link('model', 5, 50), link('model', 5)]));

    // The block is a dynamic import: on a cold run the first card outlasts vi.waitFor's 1 s, so
    // wait on it with the matcher that polls to the test's own budget.
    await expect.element(page.getByTestId('model-card').first()).toBeInTheDocument();
    await vi.waitFor(() => expect(page.getByTestId('model-card').elements()).toHaveLength(2));
    await vi.waitFor(() => expect(host().textContent).toContain('Versioned model (old)'));
    const cards = page.getByTestId('model-card').elements();
    expect(cards[0].querySelector('img')?.getAttribute('src')).toBe('old-cover.jpg');
    expect(cards[1].querySelector('img')?.getAttribute('src')).toBe('latest-cover.jpg');
  });

  test('an image card in an article is asked to play its video in place', async () => {
    renderArticle(article([link('image', 7)]));

    await expect
      .element(page.getByTestId('image-card'))
      .toHaveAttribute('data-play-in-place', 'true');
  });

  test('moving to another article starts its cards fresh', async () => {
    const view = (content: Record<string, unknown>) => (
      <BrowsingLevelProvider>
        <div data-testid="host">
          <RenderRichText content={content} />
        </div>
      </BrowsingLevelProvider>
    );
    const screen = await renderWithProviders(view(article([link('model', 1)])));
    await expect.element(page.getByText('Safe model')).toBeInTheDocument();

    await screen.rerender(view(article([link('model', 4)])));
    await expect.element(page.getByText('Other model')).toBeInTheDocument();
    // Read as "missing" against the last article's results, id 4 would also go to the
    // mature follow-up.
    expect(mocks.requests.map((r) => r.ids)).toEqual([[1], [4]]);
  });

  test('nothing is requested until a card is in view', async () => {
    mocks.state.inView = false;
    renderArticle(article([link('model', 1)]));

    await expect.element(page.getByTestId('civitai-embed-item')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mocks.requests).toEqual([]);
  });

  test('a mature model for a SFW viewer is a placeholder with neither cover nor name', async () => {
    renderArticle(article([link('model', 1), link('model', 2)]));

    await settled();
    expect(host().innerHTML).not.toContain('mature-cover.jpg');
    expect(host().textContent).not.toContain('Spicy model');
    expect(host().textContent).toContain('Safe model');
    expect(host().textContent).toContain('Mature content, hidden by your browsing settings');

    await userEvent.click(page.getByRole('button', { name: 'Show' }));
    await vi.waitFor(() => expect(host().innerHTML).toContain('mature-cover.jpg'));
  });

  test('a mature song has nothing to play until it is shown', async () => {
    renderArticle(article([link('image', 14)]));

    await settled();
    expect(page.getByRole('button', { name: 'Play' }).elements()).toHaveLength(0);

    await userEvent.click(page.getByRole('button', { name: 'Show' }));
    await expect.element(page.getByRole('button', { name: 'Play' })).toBeInTheDocument();
  });

  test('a mature image gets the same placeholder, and Show reveals only that card', async () => {
    renderArticle(article([link('image', 8), link('model', 2)]));

    await settled();
    expect(host().innerHTML).not.toContain('mature-image.jpg');
    expect(page.getByRole('button', { name: 'Show' }).elements()).toHaveLength(2);

    await userEvent.click(page.getByRole('button', { name: 'Show' }).first());
    await vi.waitFor(() => expect(host().innerHTML).toContain('mature-image.jpg'));
    expect(host().innerHTML).not.toContain('mature-cover.jpg');
  });

  // No item above the viewer's level may be fetched where they could not see it: the response
  // reaches the client whether or not it renders. Signed in, they get a yes/no per missing id;
  // signed out, not even that.
  test.each([
    ['the viewer is signed out', { user: null }, 'This model is not available', []],
    [
      'the site does not allow this rating',
      { canViewNsfw: false },
      'This model is not available',
      [{ modelIds: [2], imageIds: [] }],
    ],
    [
      'the viewer has mature content off',
      { showNsfw: false },
      'Mature content hidden',
      [{ modelIds: [2], imageIds: [] }],
    ],
  ])('when %s, a mature model shows only its tile', async (_, state, text, availability) => {
    Object.assign(mocks.state, state);
    renderArticle(article([link('model', 1), link('model', 2)]));

    await settled();
    const mature = host().querySelectorAll('[data-testid="civitai-embed-item"]')[1];
    expect(mature.textContent).toContain(text);
    expect(host().textContent).not.toContain('Spicy model');
    expect(host().innerHTML).not.toContain('mature-cover.jpg');
    expect(page.getByRole('button', { name: 'Show' }).elements()).toHaveLength(0);
    expect(mocks.requests.map((r) => r.ids)).toEqual([[1, 2]]);
    expect(mocks.availabilityRequests).toEqual(availability);
  });

  test('with mature content off, a failed availability check reads not available', async () => {
    Object.assign(mocks.state, { showNsfw: false, availability: 'fail' });
    renderArticle(article([link('model', 2)]));

    await settled();
    expect(host().textContent).toContain('This model is not available');
    expect(host().textContent).not.toContain('Mature content');
  });

  test('with mature content off, a deleted id still reads not available', async () => {
    mocks.state.showNsfw = false;
    renderArticle(article([link('model', 3)]));

    await settled();
    expect(host().textContent).toContain('This model is not available');
  });

  test('a failed request shows not-available, never the mature follow-up', async () => {
    mocks.state.server = 'fail';
    renderArticle(article([link('model', 1)]));

    await settled();
    expect(host().textContent).toContain('This model is not available');
    expect(mocks.requests).toHaveLength(1);
  });

  test('a deleted id renders the not-available tile with its plain link', async () => {
    renderArticle(article([link('model', 3)]));

    await settled();
    const tile = host().querySelector('[data-testid="civitai-embed-unavailable"]');
    expect(tile?.textContent).toContain('This model is not available');
    expect(tile?.querySelector('a')?.getAttribute('href')).toBe('/models/3');
  });
});

// Built as JSON, not parsed from HTML: an article page renders from its stored contentJson.
const fullEmbed = (...ids: number[]) => ({
  type: 'doc',
  content: [
    {
      type: 'civitaiEmbed',
      attrs: { items: ids.map((id) => ({ type: 'image', id })), display: 'full' },
    },
  ],
});

// The article column caps at 46rem (ArticleDetailLayout); 736px stands in for it.
const COLUMN = 736;
// The size the runner starts at, put back after each tall-screen test so later tests keep it.
const startViewport = [window.innerWidth, window.innerHeight] as const;
async function fullBox(id: number, viewport: [number, number]) {
  await page.viewport(...viewport);
  renderWithProviders(
    <BrowsingLevelProvider>
      <div data-testid="host" style={{ width: COLUMN }}>
        <RenderRichText content={fullEmbed(id)} />
      </div>
    </BrowsingLevelProvider>
  );
  await expect.element(page.getByTestId('civitai-embed-full')).toBeInTheDocument();
  return page.getByTestId('civitai-embed-full').element().getBoundingClientRect();
}

describe('a full-width embed on a tall screen', () => {
  afterEach(() => page.viewport(...startViewport));

  test('a portrait video is no taller than 4/3 of the column', async () => {
    const box = await fullBox(12, [1400, 2160]);
    expect(box.height).toBeLessThanOrEqual((COLUMN * 4) / 3 + 1);
    expect(box.width / box.height).toBeCloseTo(1080 / 1920, 2);
  });

  test('at 1080p the screen height still bounds a portrait video', async () => {
    const box = await fullBox(12, [1920, 1080]);
    expect(box.height).toBeCloseTo(1080 * 0.8, 0);
  });

  test('a landscape image fills the column', async () => {
    const box = await fullBox(13, [1920, 1080]);
    expect(box.width).toBeCloseTo(COLUMN, 0);
  });
});

describe('a full-width image in an article', () => {
  test('stored JSON with display full renders the full view, linked to the image', async () => {
    renderArticle(fullEmbed(7));

    await expect.element(page.getByTestId('civitai-embed-full')).toBeInTheDocument();
    expect(page.getByTestId('image-card').elements()).toHaveLength(0);
    expect(host().querySelector('[data-testid="open-image"]')?.getAttribute('href')).toBe(
      '/images/7'
    );
    expect(host().querySelector('img')?.getAttribute('src')).toBe('safe-image.jpg');
  });

  test('a video plays with native controls, outside the link', async () => {
    renderArticle(fullEmbed(9));

    await expect.element(page.getByTestId('civitai-embed-full')).toBeInTheDocument();
    const video = host().querySelector('video');
    expect(video?.controls).toBe(true);
    expect(video?.closest('a')).toBeNull();
    expect(host().querySelector('[data-testid="open-image"]')?.getAttribute('href')).toBe(
      '/images/9'
    );
  });

  test('a mature image gets the card placeholder, and Show reveals it full width', async () => {
    renderArticle(fullEmbed(8));

    await settled();
    expect(host().innerHTML).not.toContain('mature-image.jpg');
    expect(page.getByTestId('civitai-embed-full').elements()).toHaveLength(0);

    await userEvent.click(page.getByRole('button', { name: 'Show' }));
    await expect.element(page.getByTestId('civitai-embed-full')).toBeInTheDocument();
    await vi.waitFor(() => expect(host().innerHTML).toContain('mature-image.jpg'));
  });

  test('with mature content off, a mature image is only the hidden tile', async () => {
    mocks.state.showNsfw = false;
    renderArticle(fullEmbed(8));

    await settled();
    expect(host().textContent).toContain('Mature content hidden');
    expect(host().innerHTML).not.toContain('mature-image.jpg');
    expect(page.getByTestId('civitai-embed-full').elements()).toHaveLength(0);
  });

  test('display full on a model has no effect', async () => {
    renderArticle({
      type: 'doc',
      content: [
        { type: 'civitaiEmbed', attrs: { items: [{ type: 'model', id: 1 }], display: 'full' } },
      ],
    });

    await expect.element(page.getByTestId('model-card')).toBeInTheDocument();
    expect(page.getByTestId('civitai-embed-full').elements()).toHaveLength(0);
  });

  test('display full on more than one item has no effect', async () => {
    renderArticle(fullEmbed(7, 9));

    await vi.waitFor(() => expect(page.getByTestId('image-card').elements()).toHaveLength(2));
    expect(page.getByTestId('civitai-embed-full').elements()).toHaveLength(0);
  });
});
