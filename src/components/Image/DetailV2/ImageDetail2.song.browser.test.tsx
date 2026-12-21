// The real cascade, so the detail view lays out as on the site.
import '../../../../test/cascade-layer-order.css';
import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import type { ComponentProps, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { DEFAULT_THEME, MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import type * as TrpcModule from '~/utils/trpc';
import type * as ImageDetailProviderModule from '~/components/Image/Detail/ImageDetailProvider';
import { mergeDetailItems } from '~/components/Image/Detail/detail-items';
import type * as HatTurfDetailControlsModule from '~/components/HatTurf/detail/HatTurfDetailControls';
import type * as HatTurfDetailProviderModule from '~/components/HatTurf/detail/HatTurfDetailProvider';
import type * as ImageDetailCarouselModule from '~/components/Image/DetailV2/ImageDetailCarousel';

import '../../../../test/component-setup';

/**
 * A song in the real `ImageDetail2`, its children probes (the mock set of
 * `ImageDetail2.clientOnlySections.browser.test.tsx`): with the `music` flag, the cover-tinted stage,
 * Up next and the More-from card join the existing action row, whose Remix follows the song's own
 * `allowRemix`; without it the page is today's image page.
 */

const song = (metadata: Record<string, unknown>) => ({
  id: 1,
  url: 'song-1.mp3',
  nsfwLevel: 1,
  width: null,
  height: null,
  type: 'audio',
  name: null,
  postId: 5,
  poi: false,
  minor: false,
  hasMeta: true,
  metadata: { title: 'Midnight Arcade', duration: 178, ...metadata },
  tagIds: [],
  publishedAt: new Date('2026-11-01'),
  user: { id: 2, username: 'neonwave' },
  stats: {},
});

const state = vi.hoisted(() => ({
  music: true,
  show: true,
  image: null as unknown,
  // The real carousel and stage, for layout; a probe otherwise.
  realCarousel: false,
  images: null as unknown[] | null,
  index: 0,
  highlight: undefined as number | undefined,
  // A link to the song's comments (the phone player's comments button), and the sheet it opens.
  comments: false,
  active: false,
  // Sections above the Discussion tall enough that it starts out of view.
  tallAbove: false,
  // Sections that arrive after the detail does: the one above grows, then the comments below.
  late: false,
  lyrics: [] as { t: number | null; text: string }[],
  viewer: null as { id: number; isModerator?: boolean } | null,
  meta: null as Record<string, unknown> | null,
}));

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({
    'image.getSongLyrics': {
      useQuery: () => ({ data: state.lyrics, isLoading: false, isError: false }),
    },
  }),
}));
// A declaration, so the hoisted mock factory can call it.
function detailContext() {
  return {
    images: state.images ?? [state.image],
    items: mergeDetailItems(
      (state.images ?? [state.image]) as Parameters<typeof mergeDetailItems>[0],
      undefined
    ),
    navigateTo: () => undefined,
    index: state.index,
    active: state.active,
    close: () => undefined,
    toggleInfo: () => undefined,
    shareUrl: '/images/1',
    navigate: () => undefined,
    loadMore: () => undefined,
    hasMore: false,
    collection: undefined,
    hideReactions: false,
    highlight: state.highlight,
    comments: state.comments,
  };
}
vi.mock('~/components/Image/Detail/ImageDetailProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageDetailProviderModule>()),
  useImageDetailContext: () => detailContext(),
  useOptionalImageDetailContext: () => detailContext(),
}));
vi.mock('~/components/HatTurf/detail/HatTurfDetailProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof HatTurfDetailProviderModule>()),
  takesHats: () => false,
  HatTurfDetailProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  HatTurfDetailReset: () => null,
}));
vi.mock('~/components/HatTurf/detail/HatTurfDetailControls', async (importOriginal) => ({
  ...(await importOriginal<typeof HatTurfDetailControlsModule>()),
  HatTurfDetailControls: () => null,
  HatTurfDetailBadge: () => null,
}));
vi.mock('~/hooks/useCurrentUser', async (o) => ({
  ...(await o<object>()),
  useCurrentUser: () => state.viewer,
}));
vi.mock('~/providers/FeatureFlagsProvider', async (o) => ({
  ...(await o<object>()),
  useFeatureFlags: () => ({ music: state.music }),
}));
vi.mock('~/providers/BrowserSettingsProvider', async (o) => ({
  ...(await o<object>()),
  useBrowsingSettings: <T,>(select: (state: Record<string, unknown>) => T) =>
    select({ browsingLevel: 1, blurNsfw: true, showNsfw: false, autoplayGifs: false }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (o) => ({
  ...(await o<object>()),
  BrowsingLevelProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('~/providers/BrowsingSettingsAddonsProvider', async (o) => ({
  ...(await o<object>()),
  BrowsingSettingsAddonsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
const stub = vi.hoisted(() => () => null);
vi.mock('~/components/Storyline/StorylineDetail', async (o) => ({
  ...(await o<object>()),
  StorylineStageOverlay: stub,
  StorylineToolbarChip: stub,
  StorylineChapterDescription: stub,
}));
vi.mock('~/components/Storyline/StorylineChapterRail', async (o) => ({
  ...(await o<object>()),
  StorylineChapterRail: stub,
}));
vi.mock('~/components/Ads/AdhesiveAd', async (o) => ({
  ...(await o<object>()),
  AdhesiveAd: stub,
  ImageDetailFooterAd: stub,
}));
vi.mock('~/components/Ads/AdPlacements', async (o) => ({
  ...(await o<object>()),
  AdSide: () => <div data-testid="ad-side" />,
}));
vi.mock('~/components/Buzz/InteractiveTipBuzzButton', async (o) => ({
  ...(await o<object>()),
  InteractiveTipBuzzButton: stub,
}));
vi.mock('~/components/Carousel/CarouselIndicators', async (o) => ({
  ...(await o<object>()),
  CarouselIndicators: stub,
}));
vi.mock('~/components/Image/DetailV2/OwnerBlockedImageNotice', async (o) => ({
  ...(await o<object>()),
  OwnerBlockedImageNotice: stub,
}));
vi.mock('~/components/EntityCollaborator/EntityCollaboratorList', async (o) => ({
  ...(await o<object>()),
  EntityCollaboratorList: stub,
}));
vi.mock('~/components/Model3D/Posting/PostingToModel3DCard', async (o) => ({
  ...(await o<object>()),
  PostingToModel3DCard: stub,
}));
vi.mock('~/components/Image/ContextMenu/ImageContextMenu', async (o) => ({
  ...(await o<object>()),
  ImageContextMenu: stub,
}));
vi.mock('~/components/Image/DetailV2/ImagePublishedWithApp', async (o) => ({
  ...(await o<object>()),
  ImagePublishedWithApp: stub,
}));
vi.mock('~/components/Image/DownloadImage', async (o) => ({
  ...(await o<object>()),
  DownloadImage: ({
    children,
    title,
  }: {
    children: (a: { onClick: () => void; isLoading: boolean; progress: number }) => ReactNode;
    title?: string;
  }) => (
    <span data-testid="download" data-title={title}>
      {children({ onClick: () => undefined, isLoading: false, progress: 0 })}
    </span>
  ),
}));
vi.mock('~/components/Metrics', async (o) => ({
  ...(await o<object>()),
  Metrics: () => <div data-testid="reactions" />,
}));
vi.mock('~/components/Reaction/ImageReactorsPreview', async (o) => ({
  ...(await o<object>()),
  ImageReactorsPreview: stub,
}));
vi.mock('~/components/ShareButton/ShareButton', async (o) => ({
  ...(await o<object>()),
  ShareButton: ({ children }: { children: ReactNode }) => (
    <div data-testid="share-button">{children}</div>
  ),
}));
vi.mock('~/components/Image/Remix/RemixMenu', async (o) => ({
  ...(await o<object>()),
  RemixMenu: ({ children }: { children: ReactNode }) => (
    <div data-testid="remix-menu">{children}</div>
  ),
}));
vi.mock('~/components/LoginRedirect/LoginRedirect', async (o) => ({
  ...(await o<object>()),
  LoginRedirect: stub,
}));
vi.mock('~/components/Gated/Gated', () => ({
  Gated: ({ children, meta }: { children: ReactNode; meta: Record<string, unknown> }) => {
    state.meta = meta;
    return <>{children}</>;
  },
}));
vi.mock('~/components/ImageGuard/ImageGuard2', async (o) => {
  function ImageGuard2({ children }: { children: (safe: boolean) => ReactNode }) {
    return <>{children(state.show)}</>;
  }
  ImageGuard2.BlurToggle = function BlurToggle() {
    return null;
  };
  const ImageGuardContent = ({ children }: { children: (safe: boolean) => ReactNode }) => (
    <>{children(state.show)}</>
  );
  return { ...(await o<object>()), ImageGuard2, ImageGuardContent };
});
vi.mock('~/components/Image/DetailV2/ImageDetailCarousel', async (importOriginal) => {
  const actual = await importOriginal<typeof ImageDetailCarouselModule>();
  return {
    ...actual,
    ImageDetailCarousel: (props: ComponentProps<typeof actual.ImageDetailCarousel>) =>
      state.realCarousel ? (
        <actual.ImageDetailCarousel {...props} />
      ) : (
        <div data-testid="carousel" />
      ),
  };
});
vi.mock('~/components/Reaction/Reactions', async (o) => ({
  ...(await o<object>()),
  Reactions: stub,
}));
vi.mock('~/components/TrackView/TrackView', () => ({ TrackView: () => null }));
vi.mock('~/components/Sticker/StickerPlacementBar', () => ({
  StickerPlacementBar: () => <div data-testid="sticker-bar" />,
}));
vi.mock('~/components/CreatorCard/CreatorCard', async (o) => ({
  ...(await o<object>()),
  SmartCreatorCard: () => <div data-testid="creator-card" />,
}));
// The tail, as probes.
vi.mock('~/components/Image/DetailV2/ImageDetailPostCard', async (o) => ({
  ...(await o<object>()),
  ImageDetailPostCard: () => <div data-testid="post-card" />,
}));
vi.mock('~/components/VotableTags/VotableTags', async (o) => ({
  ...(await o<object>()),
  VotableTags: () => <div data-testid="votable-tags" />,
}));
vi.mock('~/components/Image/DetailV2/ImageProcess', async (o) => ({
  ...(await o<object>()),
  ImageProcess: () => <div data-testid="image-process" />,
}));
vi.mock('~/components/Image/DetailV2/ImageRemixOfDetails', async (o) => ({
  ...(await o<object>()),
  ImageRemixOfDetails: () => <div data-testid="image-remix-of" />,
}));
vi.mock('~/components/RemixGallery/RemixGalleryCard', async (o) => ({
  ...(await o<object>()),
  RemixGalleryCard: () => <div data-testid="remix-gallery" />,
}));
/** `full` px tall, or, when sections load late, `start` px and then each `[ms, px]` step in turn. */
function useLateHeight(start: number, full: number, steps: [number, number][]) {
  const [height, setHeight] = useState(state.late ? start : full);
  useEffect(() => {
    if (!state.late) return;
    const timers = steps.map(([after, next]) => setTimeout(() => setHeight(next), after));
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the steps run once, from mount
  }, []);
  return height;
}
vi.mock('~/components/Image/DetailV2/ImageGenerationData', async (o) => ({
  ...(await o<object>()),
  ImageGenerationData: function GenerationData() {
    const full = state.tallAbove ? 1200 : 40;
    const height = useLateHeight(40, full, [[200, full]]);
    return <div data-testid="generation-data" style={{ height }} />;
  },
}));
vi.mock('~/components/Image/Detail/ImageDetailComments', () => ({
  ImageDetailComments: function Comments() {
    // Its loading row first gives way to a shorter one, as the Discussion did on the site.
    const height = useLateHeight(60, state.late ? 900 : 60, [
      [100, 48],
      [450, 900],
    ]);
    return <div data-testid="image-comments" style={{ height }} />;
  },
}));
vi.mock('~/components/Image/DetailV2/ImageContestCollectionDetails', async (o) => ({
  ...(await o<object>()),
  useImageContestCollectionDetails: () => ({ collectionItems: [], post: undefined }),
  ImageContestCollectionDetails: () => <div data-testid="contest-details" />,
}));
vi.mock('~/components/Image/DetailV2/ImageExternalMeta', async (o) => ({
  ...(await o<object>()),
  ImageExternalMeta: () => <div data-testid="external-meta" />,
}));
// The Discussion card's body is the comments probe; the card itself must be open to render it.
vi.mock('~/components/Image/DetailV2/CollapsibleCard', async (o) => ({
  ...(await o<object>()),
  CollapsibleCard: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('~/components/Music/SongDetail/useMoreFromCreator', () => ({
  useMoreFromCreator: () => [],
}));
vi.mock('~/components/Music/SongDetail/SongStageBackdrop', () => ({
  SongStageBackdrop: () => <div data-testid="song-backdrop" />,
}));
vi.mock('~/components/Music/SongDetail/SongUpNextButton', () => ({
  SongUpNextButton: () => <div data-testid="song-up-next" />,
}));
vi.mock('~/components/Music/SongDetail/SongMoreFromCard', () => ({
  SongMoreFromCard: () => <div data-testid="song-more-from" />,
}));

const { ImageDetail2 } = await import('~/components/Image/DetailV2/ImageDetail2');
const { ClientOnlySectionsProvider } = await import(
  '~/components/ClientOnlySection/ClientOnlySection'
);
const { ContainerProvider } = await import('~/components/ContainerProvider/ContainerProvider');
const { PageModal } = await import('~/components/Dialog/Templates/PageModal');

/**
 * The detail, mounted again `after` ms in, as `ImageDetailProvider` does when a lone song's creator
 * songs replace it (its keyed fragment); their sections are cached by then.
 */
function RemountedDetail({ after }: { after: number }) {
  const [mount, setMount] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      state.late = false;
      setMount(1);
    }, after);
    return () => clearTimeout(timer);
  }, [after]);
  return <ImageDetail2 key={mount} />;
}

function renderDetail(
  size = { width: 1280, height: 900 },
  { remountAfter }: { remountAfter?: number } = {}
) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MantineProvider theme={{ colors: { accent: DEFAULT_THEME.colors.orange } }}>
        <div style={size}>
          <ContainerProvider containerName="main">
            <ClientOnlySectionsProvider enabled={false}>
              {remountAfter ? <RemountedDetail after={remountAfter} /> : <ImageDetail2 />}
            </ClientOnlySectionsProvider>
          </ContainerProvider>
        </div>
      </MantineProvider>
    </QueryClientProvider>
  );
}

beforeEach(async () => {
  await page.viewport(1440, 900);
  state.music = true;
  state.show = true;
  state.image = song({});
  state.realCarousel = false;
  state.images = null;
  state.index = 0;
  state.highlight = undefined;
  state.comments = false;
  state.active = false;
  state.tallAbove = false;
  state.late = false;
  state.lyrics = [];
  state.viewer = null;
  localStorage.removeItem('image-detail-open');
});

describe('a song in the image detail view', () => {
  test('keeps the action row: reactions, save, share and remix, beside Up next and the More-from card', async () => {
    await renderDetail();
    await expect.element(page.getByTestId('song-backdrop')).toBeInTheDocument();
    await expect.element(page.getByTestId('song-up-next')).toBeInTheDocument();
    await expect.element(page.getByTestId('song-more-from')).toBeInTheDocument();
    await expect.element(page.getByTestId('reactions')).toBeInTheDocument();
    await expect.element(page.getByTestId('share-button').first()).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Save' }).first()).toBeInTheDocument();
    await expect.element(page.getByTestId('remix-menu').first()).toBeInTheDocument();
  });

  test('paints no cover backdrop while the image guard hides the song', async () => {
    state.show = false;
    await renderDetail();
    await expect.element(page.getByTestId('reactions')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="song-backdrop"]')).toBeNull();
  });

  test('leaves out the image-only remix gallery card', async () => {
    await renderDetail();
    await expect.element(page.getByTestId('song-more-from')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="remix-gallery"]')).toBeNull();
  });

  test('has no Remix when the creator turned remixing off', async () => {
    state.image = song({ allowRemix: false });
    await renderDetail();
    await expect.element(page.getByTestId('reactions')).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Save' }).first()).toBeInTheDocument();
    expect(document.querySelector('[data-testid="remix-menu"]')).toBeNull();
  });

  test('names the song and its creator in the head, and previews its own card', async () => {
    await renderDetail();
    await expect.element(page.getByTestId('reactions')).toBeInTheDocument();
    expect(state.meta).toMatchObject({
      title: 'Midnight Arcade by neonwave | Civitai Music',
      linkPreview: { title: 'Midnight Arcade by neonwave' },
      ogEndpoint: '/api/og?type=song&id=1',
      canonical: '/images/1',
    });
    expect(state.meta?.images).toBeUndefined();
    expect(state.meta?.schema).toBeUndefined();
  });

  test('keeps a mature song’s title off its link preview', async () => {
    state.image = { ...song({}), nsfwLevel: 4 };
    await renderDetail();
    await expect.element(page.getByTestId('reactions')).toBeInTheDocument();
    expect(state.meta).toMatchObject({
      title: 'Midnight Arcade by neonwave | Civitai Music',
      linkPreview: { title: 'Song by neonwave' },
    });
  });

  test('downloads under the song’s title', async () => {
    state.image = song({ title: 'Midnight Arcade' });
    await renderDetail();
    await expect
      .element(page.getByTestId('download').first())
      .toHaveAttribute('data-title', 'Midnight Arcade');
  });

  test('an image keeps its stored name, even with a title in its metadata', async () => {
    state.image = { ...song({ title: 'Midnight Arcade' }), type: 'image' };
    await renderDetail();
    await expect.element(page.getByTestId('download').first()).toBeInTheDocument();
    expect(page.getByTestId('download').first().element().hasAttribute('data-title')).toBe(false);
  });

  test('has no Stickers on a desktop: a sticker cannot be placed on a song yet', async () => {
    await renderDetail();
    await expect.element(page.getByTestId('reactions')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="sticker-bar"]')).toBeNull();
  });

  test('has no Stickers on a phone either', async () => {
    await page.viewport(390, 844);
    await renderDetail({ width: 390, height: 844 });
    await expect.element(page.getByTestId('reactions').first()).toBeInTheDocument();
    expect(document.querySelector('[data-testid="sticker-bar"]')).toBeNull();
  });

  test('an image keeps its Stickers', async () => {
    state.image = { ...song({}), type: 'image' };
    await renderDetail();
    await expect.element(page.getByTestId('sticker-bar')).toBeInTheDocument();
  });

  test('is today’s image page while the music flag is off', async () => {
    state.music = false;
    await renderDetail();
    await expect.element(page.getByTestId('reactions')).toBeInTheDocument();
    await expect.element(page.getByTestId('sticker-bar')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="song-backdrop"]')).toBeNull();
    expect(document.querySelector('[data-testid="song-up-next"]')).toBeNull();
    expect(document.querySelector('[data-testid="song-more-from"]')).toBeNull();
    await expect.element(page.getByTestId('remix-gallery')).toBeInTheDocument();
  });
});

describe('a song between other songs (the creator’s list the global player opens it in)', () => {
  // The carousel mounts the slides either side too; three song stages side by side are wider
  // than the stage, and they used to widen it and push the sidebar off the window (S13).
  test('keeps the sidebar inside the window', async () => {
    await page.viewport(1920, 1000);
    state.realCarousel = true;
    state.images = [1, 2, 3].map((id) => ({ ...song({}), id }));
    state.image = state.images[1];
    state.index = 1;
    await renderDetail({ width: 1920, height: 1000 });
    await expect.element(page.getByTestId('creator-card')).toBeInTheDocument();
    await expect
      .poll(() => document.querySelectorAll('[data-testid="song-detail-stage"]').length)
      .toBe(3);
    const sheet = page.getByTestId('image-detail-sheet').element().getBoundingClientRect();
    expect(sheet.width).toBe(450);
    expect(sheet.right).toBeLessThanOrEqual(1920);
  });
});

describe('a link to one of the song’s comments', () => {
  // The reader folded the sidebar away on an earlier visit.
  beforeEach(() => localStorage.setItem('image-detail-open', 'false'));

  test('shows the sidebar the comment is in', async () => {
    state.highlight = 777;
    await renderDetail();
    await expect.element(page.getByTestId('creator-card')).toBeInTheDocument();
    await expect
      .poll(() => page.getByTestId('image-detail-sheet').element().getBoundingClientRect().width)
      .toBe(450);
    await expect.poll(() => localStorage.getItem('image-detail-open')).toBe('true');
  });

  test('without one, the folded sidebar stays folded', async () => {
    await renderDetail();
    await expect.element(page.getByTestId('song-backdrop')).toBeInTheDocument();
    expect(page.getByTestId('image-detail-sheet').element().getBoundingClientRect().width).toBe(0);
  });
});

describe('a link to the song’s comments', () => {
  /**
   * Whether the Discussion probe is in view in the scroll area it is in. With little below it, the
   * area cannot scroll it to the very top, only into view.
   */
  function discussionInView() {
    const comments = page.getByTestId('image-comments').element();
    let scroller = comments.parentElement;
    while (scroller && !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY))
      scroller = scroller.parentElement;
    if (!scroller) return false;
    const top = comments.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    return top >= 0 && top < scroller.clientHeight;
  }

  test('on a phone, the open sheet lands on the Discussion', async () => {
    await page.viewport(390, 844);
    state.comments = true;
    state.active = true;
    state.tallAbove = true;
    await renderDetail({ width: 390, height: 844 });
    await expect.element(page.getByTestId('image-comments')).toBeInTheDocument();
    await expect.poll(discussionInView).toBe(true);
  });

  test('on a desktop, it shows the folded sidebar and brings the Discussion into it', async () => {
    localStorage.setItem('image-detail-open', 'false');
    state.comments = true;
    state.tallAbove = true;
    await renderDetail({ width: 1280, height: 600 });
    await expect
      .poll(() => page.getByTestId('image-detail-sheet').element().getBoundingClientRect().width)
      .toBe(450);
    await expect.poll(discussionInView).toBe(true);
  });

  /** The Discussion probe's top, from the top of the scroll area it is in. */
  function discussionOffset(comments: Element) {
    // Any scroll container: a scroll area mounting has not turned its scrolling on yet.
    let scroller = comments.parentElement;
    while (scroller && ['visible', 'clip'].includes(getComputedStyle(scroller).overflowY))
      scroller = scroller.parentElement;
    if (!scroller) return undefined;
    return Math.round(comments.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
  }

  test('on a phone, the landing holds still while the sections around the Discussion load', async () => {
    await page.viewport(390, 844);
    state.comments = true;
    state.active = true;
    state.tallAbove = true;
    state.late = true;
    // Where the Discussion is in every frame it is shown in, from the one it first mounts in: an
    // animation frame runs just before the browser paints it. And each frame it is hidden in once
    // it has been shown.
    const offsets: number[] = [];
    const hiddenAgainAt: number[] = [];
    let sampling = true;
    const sample = (time: number) => {
      const comments = document.querySelector('[data-testid="image-comments"]');
      if (comments && getComputedStyle(comments).visibility !== 'hidden') {
        const offset = discussionOffset(comments);
        if (offset !== undefined) offsets.push(offset);
      } else if (comments && offsets.length) hiddenAgainAt.push(Math.round(time));
      if (sampling) requestAnimationFrame(sample);
    };
    const mountWatch = new MutationObserver(() => {
      if (!document.querySelector('[data-testid="image-comments"]')) return;
      mountWatch.disconnect();
      requestAnimationFrame(sample);
    });
    mountWatch.observe(document.body, { childList: true, subtree: true });
    // Mounted again once the late sections are in, as when the creator's songs arrive.
    await renderDetail({ width: 390, height: 844 }, { remountAfter: 1000 });
    await expect.element(page.getByTestId('image-comments')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 1600));
    sampling = false;

    // Shown only where it landed, at the top, and never anywhere else; never hidden again.
    expect(offsets.length).toBeGreaterThan(0);
    expect(offsets[0], offsets.join(' ')).toBeLessThan(120);
    expect({ offsets: [...new Set(offsets)], hiddenAgainAt }, offsets.join(' ')).toEqual({
      offsets: [offsets[0]],
      hiddenAgainAt: [],
    });
  });

  test('without it, the sheet opens at its top', async () => {
    await page.viewport(390, 844);
    state.active = true;
    state.tallAbove = true;
    await renderDetail({ width: 390, height: 844 });
    await expect.element(page.getByTestId('image-comments')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(discussionInView()).toBe(false);
  });
});

describe('the song stage beside the open sidebar', () => {
  const LYRICS = [
    'Neon rain on the arcade glass, every coin a little wish',
    'We were kings of the high score table until the morning came',
    'Midnight arcade, midnight arcade, keep the lights on for me',
  ].map((text, i) => ({ t: i * 10_000, text }));

  // The window sizes the user reported at and the narrowest desktop one, each with and without lyrics.
  for (const [width, height] of [
    [1860, 1080],
    [1280, 900],
  ])
    for (const withLyrics of [false, true])
      test(`fits left of the sidebar at ${width}px ${
        withLyrics ? 'with lyrics' : 'without lyrics'
      }`, async () => {
        await page.viewport(width, height);
        state.realCarousel = true;
        state.lyrics = withLyrics ? LYRICS : [];
        // Among the creator's other songs, as the detail view usually opens it.
        state.images = [1, 2, 3].map((id) => ({ ...song({}), id }));
        state.image = state.images[1];
        state.index = 1;
        await renderDetail({ width, height });
        const stage = page.getByTestId('song-detail-stage').nth(1);
        await expect.element(stage).toBeInTheDocument();
        await expect
          .element(
            withLyrics
              ? stage.getByTestId('song-lyrics')
              : stage.getByText('No lyrics on this one.')
          )
          .toBeVisible();
        const sheet = page.getByTestId('image-detail-sheet').element().getBoundingClientRect();
        expect(sheet.width).toBe(450);
        expect(sheet.right).toBeLessThanOrEqual(width);
        // The stage is a carousel slide, so measure within it: no wider than the room left of the
        // sidebar, and nothing in it past its right edge.
        const box = stage.element().getBoundingClientRect();
        const contentRight = Math.max(
          ...[...stage.element().querySelectorAll('*')].map(
            (el) => el.getBoundingClientRect().right
          )
        );
        expect({ stage: box.width, overflow: Math.max(0, contentRight - box.right) }).toEqual({
          stage: sheet.left,
          overflow: 0,
        });
      });
});

describe('the sidebar toggle', () => {
  test('is named for what it does, and the name follows the state', async () => {
    await renderDetail();
    const hide = page.getByRole('button', { name: 'Hide details' });
    await expect.element(hide).toHaveAttribute('aria-expanded', 'true');
    await hide.click();
    const show = page.getByRole('button', { name: 'Show details' });
    await expect.element(show).toHaveAttribute('aria-expanded', 'false');
    await show.click();
    await expect.element(page.getByRole('button', { name: 'Hide details' })).toBeInTheDocument();
  });
});

describe('the detail view over the site with the player bar open', () => {
  const BAR = 72;
  // The site's column as BaseLayout builds it: the page row, then the player bar as the last row.
  // The detail view opens as a routed dialog inside `#main` (`ImageDetailModal`: a full-screen
  // PageModal, not portalled).
  function renderUnderBar(withBar: boolean) {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <MantineProvider theme={{ colors: { accent: DEFAULT_THEME.colors.orange } }}>
          <div className="flex h-screen flex-col">
            <div className="flex flex-1 overflow-hidden">
              <ContainerProvider id="main" containerName="main" className="flex-1">
                <PageModal
                  opened
                  onClose={() => undefined}
                  withCloseButton={false}
                  withinPortal={false}
                  withOverlay={false}
                  lockScroll={false}
                  padding={0}
                  fullScreen
                >
                  <ClientOnlySectionsProvider enabled={false}>
                    <ImageDetail2 />
                  </ClientOnlySectionsProvider>
                </PageModal>
              </ContainerProvider>
            </div>
            {withBar && (
              <div data-music-player-bar="" className="shrink-0" style={{ height: BAR }} />
            )}
          </div>
        </MantineProvider>
      </QueryClientProvider>
    );
  }

  for (const withBar of [true, false])
    test(`ends ${
      withBar ? 'above the bar' : 'at the window’s bottom'
    }, its last card reachable`, async () => {
      await page.viewport(1860, 1080);
      await renderUnderBar(withBar);
      await expect.element(page.getByTestId('song-more-from')).toBeInTheDocument();
      const bottom = withBar ? 1080 - BAR : 1080;
      const sheet = page.getByTestId('image-detail-sheet').element();
      expect(sheet.getBoundingClientRect().bottom).toBeLessThanOrEqual(bottom);
      const last = page.getByTestId('song-more-from').element();
      last.scrollIntoView({ block: 'end' });
      await expect.poll(() => last.getBoundingClientRect().bottom).toBeLessThanOrEqual(bottom);
    });
});

describe('the song’s ⋯ menu', () => {
  // The image menu's actions that don't apply to a song.
  const IMAGE_ONLY = [
    'Add to Showcase',
    'Flag as minor',
    'Flag as POI',
    'View Post',
    'Edit Post',
    'More like this',
    'Report image',
  ];
  async function menuItems(viewer: { id: number; isModerator?: boolean } | null) {
    state.viewer = viewer;
    renderDetail();
    await userEvent.click(page.getByRole('button', { name: 'Song options' }));
    await expect.element(page.getByRole('menuitem', { name: 'Share' })).toBeVisible();
    return [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
  }

  // Save and Report sit behind LoginRedirect, which this file stubs out.
  // The detail is the song's page already, as a page or as a dialog over a feed.
  test('offers a listener share, no open, no delete and no image-only action', async () => {
    const items = await menuItems({ id: 99 });
    expect(items).toContain('Share');
    expect(items).not.toContain('Open song');
    expect(items).not.toContain('Delete song');
    for (const name of IMAGE_ONLY) expect(items).not.toContain(name);
  });

  test('lets the owner delete the song', async () => {
    expect(await menuItems({ id: 2 })).toContain('Delete song');
  });

  test('gives a moderator the song tools, without the minor and POI flags', async () => {
    const items = await menuItems({ id: 99, isModerator: true });
    expect(items).toEqual(
      expect.arrayContaining([
        'Lookup song',
        'Remove as ToS violation',
        'Rescan song',
        'Report CSAM',
        'Delete song',
      ])
    );
    for (const name of IMAGE_ONLY) expect(items).not.toContain(name);
  });
});
