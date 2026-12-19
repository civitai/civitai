import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

// Browser mode: the second slide only renders once the carousel has measured which slides are in
// view, and a priority on it is exactly the mistake this file exists to catch.
//
// The first carousel picture is the model page's most common LCP element. It must reach the DOM as
// `<img loading="eager" fetchpriority="high">`, and no other slide may — every priority image
// competes with the others for the same bandwidth.

const mocks = vi.hoisted(() => {
  const image = (id: number) => ({
    id,
    type: 'image',
    url: `0a1b2c3d-0000-4000-8000-00000000c00${id}`,
    name: `picture-${id}`,
    width: 800,
    height: 600,
    nsfwLevel: 1,
    hasMeta: false,
    metadata: {},
    reactions: [],
    stats: {},
    user: { id: 9 },
    userId: 9,
    tagIds: [],
    eventDecoration: null,
  });
  // Ids 7, 3, 5: the first slide is NOT the lowest or highest id, so a priority keyed on the id
  // rather than the slide position cannot pass.
  return { images: [image(7), image(3), image(5)] };
});

// Spread the originals: the real ImagePreview → EdgeMedia chain imports other exports of these.
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  BrowsingLevelProvider: ({ children }: any) => <>{children}</>,
}));
vi.mock('~/providers/BrowsingSettingsAddonsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  BrowsingSettingsAddonsProvider: ({ children }: any) => <>{children}</>,
}));
vi.mock('~/components/HiddenPreferences/HiddenPreferencesProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  HiddenPreferencesProvider: ({ children }: any) => <>{children}</>,
}));
// eslint-disable-next-line local-rules/no-wholesale-module-mock -- ModelCarousel imports one hook
vi.mock('~/components/Image/image.utils', () => ({
  useQueryImages: () => ({ images: mocks.images, flatData: mocks.images, isLoading: false }),
}));
vi.mock('~/components/Image/ExplainHiddenImages/ExplainHiddenImages', () => ({
  useExplainHiddenImages: () => ({ hasHidden: false }),
  ExplainHiddenImages: () => null,
}));
vi.mock('~/components/ContainerProvider/useContainerSmallerThan', () => ({
  useContainerSmallerThan: () => false,
}));
vi.mock('~/components/Tours/ToursProvider', () => ({
  useTourContext: () => ({ running: false, helpers: undefined }),
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFeatureFlags: () => ({}),
}));
vi.mock('~/components/ImageGuard/ImageGuard2', () => {
  const ImageGuard2 = ({ children }: any) => <>{children(true)}</>;
  ImageGuard2.BlurToggle = function BlurToggle() {
    return null;
  };
  return { ImageGuard2 };
});
vi.mock('~/components/RetractedMedia/retracted-media', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRetractedMedia: () => ({ src: undefined, onCdnError: undefined, mediaRef: undefined }),
}));
vi.mock('~/components/Reaction/Reactions', () => ({ Reactions: () => null }));
vi.mock('~/components/Image/ContextMenu/ImageContextMenu', () => ({
  ImageContextMenu: () => null,
}));
vi.mock('~/components/Image/Meta/ImageMetaPopover', () => ({ ImageMetaPopover2: () => null }));
vi.mock('~/components/Image/Remix/RemixMenu', () => ({
  RemixMenu: () => null,
  isRemixMenuVisible: () => false,
}));
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  RoutedDialogLink: ({ children }: any) => <span>{children}</span>,
}));
vi.mock('~/components/TrackView/ImpressionSentinel', () => ({ ImpressionSentinel: () => null }));

import '~/styles/globals.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { ModelCarousel } from '~/components/Model/ModelCarousel/ModelCarousel';

/** The rendered carousel pictures, keyed by the image id their edge URL carries. */
function pictures() {
  const byId = new Map<number, HTMLImageElement>();
  for (const img of document.querySelectorAll<HTMLImageElement>('img')) {
    const id = mocks.images.find((i) => img.getAttribute('src')?.includes(i.url))?.id;
    if (id !== undefined && !byId.has(id)) byId.set(id, img);
  }
  return byId;
}

describe('model page carousel: the first picture is the LCP candidate', () => {
  test('only the first slide is fetched eagerly at high priority', async () => {
    // Desktop: two slides are in view, so the second slide's picture is rendered too.
    await page.viewport(1100, 800);
    renderWithProviders(
      <div style={{ width: 1000 }}>
        <ModelCarousel modelId={1} modelVersionId={2} modelUserId={9} limit={3} />
      </div>
    );
    await vi.waitFor(() => expect(pictures().has(3)).toBe(true));

    const first = pictures().get(7);
    const second = pictures().get(3);
    expect(first?.getAttribute('fetchpriority')).toBe('high');
    expect(first?.getAttribute('loading')).toBe('eager');
    expect(second?.hasAttribute('fetchpriority')).toBe(false);
    expect(second?.getAttribute('loading')).not.toBe('eager');
    // Exactly one priority picture in the whole carousel.
    expect(document.querySelectorAll('img[fetchpriority="high"]')).toHaveLength(1);
  });
});
