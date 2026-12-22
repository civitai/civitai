import type * as CardStickerOverlayModule from '~/components/Sticker/CardStickerOverlay';
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as RoutedDialogLinkModule from '~/components/Dialog/RoutedDialogLink';
import type * as Trpc from '~/utils/trpc';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';

const guard = { safe: true };
const features: Record<string, boolean> = {
  stickerPlacement: true,
  imageCardInfoButton: false,
  imageGeneration: false,
};
const viewer = { isModerator: false };
/** Whether the mocked CDN media refuses to load. */
const cdn = { refuses: false, failedBeforeAttach: null as HTMLImageElement | null };

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => features,
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof Trpc>()), trpc: makeTrpcProxy() };
});
vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    id: 1,
    isModerator: viewer.isModerator,
    muted: false,
    filePreferences: {},
  }),
}));
vi.mock('~/components/Image/Providers/ImagesProvider', () => ({
  ImagesProvider: ({ children }: { children: ReactNode }) => children,
  useImagesContext: () => ({ getImages: () => [] }),
}));
vi.mock('~/components/Image/ContextMenu/ImageContextMenu', () => ({
  ImageContextMenu: () => null,
}));
vi.mock('~/components/Image/Remix/RemixMenu', () => ({
  RemixMenu: () => null,
  isRemixMenuVisible: () => false,
}));
vi.mock('~/components/RemixGallery/use-remix-card-data', () => ({
  useRemixCardData: () => ({ any: false }),
}));
vi.mock('~/components/RemixGallery/RemixedCardFlyout', () => ({ RemixedCardFlyout: () => null }));
vi.mock('~/components/Tours/ToursProvider', () => ({
  useTourContext: () => ({ running: false, helpers: null }),
}));
vi.mock('~/components/Storyline/StorylineBatchProvider', () => ({
  useStorylineForPost: () => undefined,
}));
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<typeof RoutedDialogLinkModule>()),
  // Marks where the card links to the image detail, without opening a dialog.
  RoutedDialogLink: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-detail-link className={className}>
      {children}
    </div>
  ),
  triggerRoutedDialog: () => undefined,
}));
vi.mock('~/components/EdgeMedia/EdgeMedia', async (importOriginal) => {
  const { useEffect } = await import('react');
  function EdgeMedia2({
    onError,
    mediaRef,
    loading,
    priority,
  }: {
    onError?: (e: { target: EventTarget | null }) => void;
    mediaRef?: [HTMLImageElement | null, (img: HTMLImageElement | null) => void];
    loading?: string;
    priority?: boolean;
  }) {
    useEffect(() => {
      if (cdn.refuses) onError?.({ target: null });
      // As EdgeMedia does: the element, once mounted, whatever already happened to it.
      if (cdn.failedBeforeAttach) mediaRef?.[1](cdn.failedBeforeAttach);
    }, [onError, mediaRef]);
    return (
      <div
        data-testid="cdn-mock"
        data-loading={loading}
        data-priority={String(!!priority)}
        style={{
          width: '100%',
          height: '100%',
          background: 'linear-gradient(135deg,#3b5bdb,#9c36b5)',
        }}
      />
    );
  }
  return { ...(await importOriginal<object>()), EdgeMedia2 };
});
vi.mock('~/components/ImageGuard/ImageGuard2', () => {
  function ImageGuard2({ children }: { children: (safe: boolean) => ReactNode }) {
    return <>{children(guard.safe)}</>;
  }
  ImageGuard2.BlurToggle = function BlurToggle() {
    return null;
  };
  return { ImageGuard2 };
});
vi.mock('~/components/LoginPopover/LoginPopover', () => ({
  LoginPopover: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('~/components/Sticker/StickerPlacementBatchProvider', () => ({
  useStickerPlacementBatch: () => ({ count: 1, pending: [] }),
}));
vi.mock('~/components/Metrics/useMetricSubscription', () => ({
  useMetricSubscription: () => undefined,
}));
vi.mock('~/components/Sticker/CardStickerOverlay', async (importOriginal) => ({
  ...(await importOriginal<typeof CardStickerOverlayModule>()),
  CardStickerOverlay: () => null,
}));
vi.mock('~/components/Buzz/InteractiveTipBuzzButton', () => ({
  InteractiveTipBuzzButton: ({ children }: { children: ReactNode }) => <>{children}</>,
  useBuzzTippingStore: () => 0,
}));

import { ImagesCard } from './ImagesCard';
import { ImagePreview } from '~/components/ImagePreview/ImagePreview';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { renderWithProviders } from '../../../../test/component-setup';
import { MediaType } from '~/shared/utils/prisma/enums';
import { getImagesCardFooterHeight } from './images-card-footer';
import { TreeCardBatchContext } from '~/components/Events/TreeFarm/TreeCardBatchProvider';
import type { TreeCard } from '~/server/events/tree-farm/tree-card';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';

function imageData(s: Record<string, number>, extra: Record<string, unknown> = {}) {
  return {
    ...extra,
    id: 1,
    url: 'x',
    type: MediaType.image,
    name: 'card.png',
    metadata: null,
    nsfwLevel: 1,
    width: 700,
    height: 900,
    hasMeta: false,
    poi: false,
    publishedAt: new Date('2026-01-01'),
    reactions: [],
    user: { id: 2, username: 'someone' },
    stats: {
      likeCountAllTime: s.like,
      dislikeCountAllTime: 0,
      heartCountAllTime: s.heart,
      laughCountAllTime: s.laugh,
      cryCountAllTime: s.cry,
      tippedAmountCountAllTime: s.tip,
    },
  } as any;
}

// Regression: on the /images and /videos feeds, three-digit
// counts were clipped ("4:" for 432) with room left in the row, and the sticker count was a
// different size from the reactions.
const stats = { like: 432, heart: 321, laugh: 45, cry: 23, tip: 345 };
const maxed = { like: 999999, heart: 999999, laugh: 999999, cry: 999999, tip: 999999 };

const zero = { like: 0, heart: 0, laugh: 0, cry: 0, tip: 0 };

const FEED_CARD_WIDTHS = [181, 245, 288, 320, 358];

const card = () => document.querySelector('[data-testid="shot"]')!;

function render(s: Record<string, number>, width = 245) {
  renderWithProviders(
    <IntersectionObserverProvider>
      <div data-testid="shot" style={{ width }}>
        <ImagesCard data={imageData(s)} height={width * 1.2} />
      </div>
    </IntersectionObserverProvider>
  );
}

async function renderCard(s: Record<string, number>, width: number) {
  renderWithProviders(
    <IntersectionObserverProvider>
      <div data-testid="shot" style={{ width }}>
        <ImagesCard data={imageData(s)} height={width * 1.2} />
      </div>
    </IntersectionObserverProvider>
  );
  await vi.waitFor(() => {
    expect(document.body.querySelectorAll('[aria-label$="reaction"]').length).toBeGreaterThan(0);
  });
}

// A clipped label keeps its full text in the DOM and loses the rest to overflow:hidden, so the
// check is on layout (the label is wider than its box), not on text.
function clippedLabels() {
  const labels = [
    ...card().querySelectorAll<HTMLElement>('[class*="-Button-label"], [class*="-Badge-label"]'),
  ];
  // Four reactions, the Buzz tip and the sticker chip. A selector that stopped matching would
  // otherwise pass this check with nothing measured.
  expect(labels.length).toBeGreaterThanOrEqual(5);
  // A hidden row has zero-width labels, which are not "clipped" and would pass.
  expect(labels.every((el) => el.getBoundingClientRect().width > 0)).toBe(true);
  return labels.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent);
}

function overflowPastCard() {
  const right = card().getBoundingClientRect().right;
  return [...card().querySelectorAll('button, [class*="-Badge-root"]')]
    .filter((el) => el.getBoundingClientRect().right > right + 0.5)
    .map((el) => el.textContent);
}

describe('ImagesCard action row', () => {
  test.each(FEED_CARD_WIDTHS)('never clips a count it draws at %ipx', async (width) => {
    await renderCard(stats, width);

    expect(clippedLabels()).toEqual([]);
    expect(overflowPastCard()).toEqual([]);
    expect(document.body.querySelectorAll('[aria-label$="reaction"]')).toHaveLength(4);
  });

  test.each(FEED_CARD_WIDTHS)('never clips a maxed count it draws at %ipx', async (width) => {
    await renderCard(maxed, width);

    expect(clippedLabels()).toEqual([]);
    expect(overflowPastCard()).toEqual([]);
  });

  test('puts the sticker and Buzz counts at the reaction count size', async () => {
    await renderCard(stats, 245);

    const fontOf = (el: Element | null) => (el ? getComputedStyle(el).fontSize : null);
    const reaction = document.body.querySelector(
      '[aria-label$="reaction"] [class*="-Button-label"]'
    );
    const sticker = card().querySelector('button[aria-label$="sticker"] p');
    const tip = card().querySelector('[class*="-Badge-label"]');
    expect(fontOf(sticker)).not.toBeNull();
    expect(fontOf(sticker)).toBe(fontOf(reaction));
    expect(fontOf(tip)).toBe(fontOf(reaction));
  });

  test('shows no row at all on a read-only card nobody reacted to', async () => {
    guard.safe = false;
    try {
      render(zero);
      await new Promise((r) => setTimeout(r, 100));
      // The sticker badge is outside the reaction row and stays (it did before).
      expect(card().querySelector('[aria-label$="reaction"], [class*="-Badge-root"]')).toBeNull();
    } finally {
      guard.safe = true;
    }
  });

  test('a click in the row padding does not reach the card link', async () => {
    const onClick = vi.fn();
    renderWithProviders(
      <IntersectionObserverProvider>
        <div data-testid="shot" style={{ width: 245 }} onClick={onClick}>
          <ImagesCard data={imageData(stats)} height={300} />
        </div>
      </IntersectionObserverProvider>
    );
    await vi.waitFor(() => {
      expect(document.body.querySelectorAll('[aria-label$="reaction"]').length).toBeGreaterThan(0);
    });
    const footer = document.body
      .querySelector('[aria-label$="reaction"]')!
      .closest('[class*="actionsFooter"]')!;
    (footer as HTMLElement).click();
    expect(onClick).not.toHaveBeenCalled();
  });
});

// The /images feed's first row is on screen at first paint; its image is usually the page's LCP.
// The grid marks that row `priority`, and the card must hand it to its media, which then loads
// at once instead of lazily (see EdgeImage). The rest of the feed stays lazy.
describe('a first-row card', () => {
  function renderFeedCard(priority?: boolean) {
    renderWithProviders(
      <IntersectionObserverProvider>
        <div data-testid="shot" style={{ width: 245 }}>
          <ImagesCard data={imageData(zero)} height={294} priority={priority} />
        </div>
      </IntersectionObserverProvider>
    );
  }
  const media = () => document.querySelector<HTMLElement>('[data-testid="cdn-mock"]');

  test('hands priority to its media', async () => {
    renderFeedCard(true);
    await vi.waitFor(() => expect(media()).not.toBeNull());
    expect(media()!.dataset).toMatchObject({ priority: 'true', loading: 'lazy' });
  });

  test('any other card keeps its media lazy, without priority', async () => {
    renderFeedCard();
    await vi.waitFor(() => expect(media()).not.toBeNull());
    expect(media()!.dataset).toMatchObject({ priority: 'false', loading: 'lazy' });
  });
});

describe('a scanned image the CDN refuses', () => {
  const routeImg = () => document.querySelector('img[src="/api/mod/retracted-media/1"]');
  const renderScanned = async () =>
    await renderWithProviders(
      <IntersectionObserverProvider>
        <ImagesCard data={imageData(zero, { ingestion: 'Scanned' })} height={300} />
      </IntersectionObserverProvider>
    );
  const setUp = (isModerator: boolean, cdnLeg: boolean) => {
    viewer.isModerator = isModerator;
    features.modRetractedMedia = true;
    features.modRetractedMediaCdnLeg = cdnLeg;
    cdn.refuses = true;
  };
  afterEach(() => {
    viewer.isModerator = false;
    features.modRetractedMedia = false;
    features.modRetractedMediaCdnLeg = false;
    cdn.refuses = false;
    cdn.failedBeforeAttach = null;
  });

  // A server-rendered image can fail before hydration attaches onError, and that event is not replayed.
  test("moves a moderator's card whose image failed before it was attached", async () => {
    setUp(true, true);
    cdn.refuses = false;
    cdn.failedBeforeAttach = await new Promise<HTMLImageElement>((resolve) => {
      const img = new Image();
      img.onerror = () => resolve(img);
      img.src = '/__missing__.png';
    });
    await renderScanned();
    await expect.poll(routeImg).not.toBeNull();
  });

  test("moves a moderator's card to the retracted-media route, at full opacity", async () => {
    setUp(true, true);
    await renderScanned();
    await expect.poll(routeImg).not.toBeNull();
    // Dimmed is for a blocked image; a scanned one served this way is shown as it is.
    expect(routeImg()!.classList.contains('opacity-30')).toBe(false);
  });

  // civitai/civitai#10202: the route decides which refused scanned images it serves.
  test("moves a moderator's card with the CDN-refusal leg off too", async () => {
    setUp(true, false);
    await renderScanned();
    await expect.poll(routeImg).not.toBeNull();
  });

  test('keeps everyone else on the CDN', async () => {
    setUp(false, true);
    await renderScanned();
    await expect
      .poll(() => document.querySelector('[data-testid="cdn-mock"], img[src^="/api/mod/"]'))
      .not.toBeNull();
    // The mock refuses in its first effect; act flushes it, so a fallback would be committed here.
    await act(async () => undefined);
    expect(routeImg()).toBeNull();
  });
});

// The model page carousel's tile mirrors this card: same hook, same route, same mocks.
describe('a model carousel tile (ImagePreview) the CDN refuses', () => {
  const ID = 990000701;
  const routeImg = () => document.querySelector(`img[src="/api/mod/retracted-media/${ID}"]`);
  const cdnTile = () => document.querySelector('[data-testid="cdn-mock"]');
  const preview = (over: Record<string, unknown> = {}) => ({
    id: ID,
    url: `key-${ID}`,
    name: null,
    type: MediaType.image,
    width: 512,
    height: 768,
    hash: null,
    ingestion: 'Scanned' as const,
    ...over,
  });
  const render = async (over: Record<string, unknown> = {}) =>
    await renderWithProviders(
      <ImagePreview image={preview(over) as never} style={{ width: 300 }} />
    );
  /** The mock refuses in its first effect; act flushes it, so a fallback would be committed here. */
  const settled = async () => {
    await expect.poll(() => cdnTile() ?? routeImg()).not.toBeNull();
    await act(async () => undefined);
  };
  const setUp = (isModerator: boolean, flag = true) => {
    viewer.isModerator = isModerator;
    features.modRetractedMedia = flag;
    cdn.refuses = true;
  };
  afterEach(() => {
    viewer.isModerator = false;
    features.modRetractedMedia = false;
    cdn.refuses = false;
    cdn.failedBeforeAttach = null;
  });

  test("moves a moderator's scanned image to the retracted-media route", async () => {
    setUp(true);
    await render();
    await expect.poll(routeImg).not.toBeNull();
  });

  // A server-rendered image can fail before hydration attaches onError, and that event is not replayed.
  test("moves a moderator's image that failed before it was attached", async () => {
    setUp(true);
    cdn.refuses = false;
    cdn.failedBeforeAttach = await new Promise<HTMLImageElement>((resolve) => {
      const img = new Image();
      img.onerror = () => resolve(img);
      img.src = '/__missing__.png';
    });
    await render();
    await expect.poll(routeImg).not.toBeNull();
  });

  test('loads a blocked image from the route from the start', async () => {
    setUp(true);
    cdn.refuses = false;
    await render({ ingestion: 'Blocked' });
    await expect.poll(routeImg).not.toBeNull();
    expect(cdnTile()).toBeNull();
  });

  test('keeps everyone else on the CDN', async () => {
    setUp(false);
    await render();
    await settled();
    expect(routeImg()).toBeNull();
  });

  test('keeps a moderator on the CDN while the flag is off', async () => {
    setUp(true, false);
    await render();
    await settled();
    expect(routeImg()).toBeNull();
  });

  // The other callers pass images without `ingestion`; they keep the CDN as before.
  test('keeps an image with no ingestion on the CDN', async () => {
    setUp(true);
    await render({ ingestion: undefined });
    await settled();
    expect(routeImg()).toBeNull();
  });
});

describe('a shipped tree', () => {
  const faces = [1, 2, 3, 4].map((id) => ({
    id,
    username: `elf${id}`,
    image: null,
    profilePicture: null,
  }));
  // Width passed as the feed passes it: it decides the footer's rows and height.
  const renderTree = (tree: TreeCard, width = 245) =>
    renderWithProviders(
      <BrowserSettingsProvider>
        <TreeCardBatchContext.Provider value={{ 1: tree }}>
          <IntersectionObserverProvider>
            <div data-testid="shot" style={{ width }}>
              <ImagesCard data={imageData(stats)} height={width * 1.2} width={width} />
            </div>
          </IntersectionObserverProvider>
        </TreeCardBatchContext.Provider>
      </BrowserSettingsProvider>
    );

  test.each([245, 420])(
    'swaps reactions and the tip for faces and the event button at %ipx',
    async (width) => {
      renderTree({ ornaments: 19, people: 31, faces }, width);
      const button = await vi.waitFor(() => {
        const link = card().querySelector<HTMLAnchorElement>('a[href="/events/treefarm2026"]');
        expect(link).not.toBeNull();
        return link!;
      });
      expect(button.textContent).toContain('Hang an ornament');
      expect(card().textContent).toContain('+27 decorated this tree');
      const faceBoxes = [...card().querySelectorAll('[data-tree-faces] > *')].map((el) =>
        el.getBoundingClientRect()
      );
      expect(faceBoxes).toHaveLength(4);
      expect(faceBoxes.every((box) => box.width > 0)).toBe(true);
      for (let i = 1; i < faceBoxes.length; i++)
        expect(faceBoxes[i].left - faceBoxes[i - 1].left).toBeGreaterThan(faceBoxes[i].width / 2);
      expect(card().querySelector('[aria-label$="reaction"], [class*="-Badge-root"]')).toBeNull();
      // The masonry reserved the reactions footer's height for this card.
      const footer = button.closest<HTMLElement>('[data-tree-footer]')!;
      expect(footer.getBoundingClientRect().height).toBe(getImagesCardFooterHeight(width));
      expect(overflowPastCard()).toEqual([]);
    }
  );

  test('names no extra people when every face is shown', async () => {
    renderTree({ ornaments: 3, people: 2, faces: faces.slice(0, 2) });
    await vi.waitFor(() => expect(card().textContent).toContain('decorated this tree'));
    expect(card().textContent).not.toContain('+');
  });

  test('another image on a feed holding a tree keeps its reactions', async () => {
    renderWithProviders(
      <BrowserSettingsProvider>
        <TreeCardBatchContext.Provider value={{ 2: { ornaments: 3, people: 2, faces } }}>
          <IntersectionObserverProvider>
            <div data-testid="shot" style={{ width: 245 }}>
              <ImagesCard data={imageData(stats)} height={300} width={245} />
            </div>
          </IntersectionObserverProvider>
        </TreeCardBatchContext.Provider>
      </BrowserSettingsProvider>
    );
    await vi.waitFor(() =>
      expect(card().querySelectorAll('[aria-label$="reaction"]').length).toBeGreaterThan(0)
    );
    expect(card().querySelector('a[href="/events/treefarm2026"]')).toBeNull();
  });
});

describe('an upload whose scan failed', () => {
  const renderFailed = (extra: Record<string, unknown>) =>
    renderWithProviders(
      <IntersectionObserverProvider>
        <div data-testid="shot" style={{ width: 245 }}>
          <ImagesCard
            data={{
              ...imageData(zero),
              ingestion: 'Error',
              nsfwLevel: 0,
              postId: 55,
              user: { id: 1, username: 'me' },
              ...extra,
            }}
            height={300}
            width={245}
          />
        </div>
      </IntersectionObserverProvider>
    );
  const scanFailedChip = () =>
    [...card().querySelectorAll('button')].find((b) => b.textContent === 'Scan failed');

  test("marks its owner's card with a chip that says why", async () => {
    renderFailed({ scanReason: 'unreadable' });
    await vi.waitFor(() => expect(scanFailedChip()).toBeDefined());

    await act(async () => scanFailedChip()!.click());

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("We couldn't read this file")
    );
    expect(document.body.textContent).toContain('Only you can see it until it scans.');
  });

  // No `scanReason` (Error reached outside the endpoint) reads as an unknown cause.
  test('gives a failure of no known cause a generic reason', async () => {
    renderFailed({});
    await vi.waitFor(() => expect(scanFailedChip()).toBeDefined());

    await act(async () => scanFailedChip()!.click());

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('Something went wrong while scanning')
    );
  });

  // The owner's rescan leaves the row at Rescan; a reload must not drop the in-between state.
  test('shows an upload sent for rescan as analyzing', async () => {
    renderFailed({ ingestion: 'Rescan' });
    await vi.waitFor(() => expect(card().textContent).toContain('Analyzing'));
    expect(scanFailedChip()).toBeUndefined();
  });

  describe('whose file never reached storage', () => {
    afterEach(() => {
      cdn.refuses = false;
    });
    const uploadFailedChip = () =>
      [...card().querySelectorAll('button')].find((b) => b.textContent === 'Upload failed');

    test('shows a placeholder, not a broken image, and offers only the post', async () => {
      cdn.refuses = true;
      renderFailed({ scanReason: 'temporary' });
      await vi.waitFor(() => expect(uploadFailedChip()).toBeDefined());

      expect(card().querySelector('[data-testid="cdn-mock"]')).toBeNull();
      expect(card().textContent).toContain("Couldn't load this file");
      // Its detail view would only show the same broken image.
      expect(card().querySelector('[data-detail-link]')).toBeNull();

      await act(async () => uploadFailedChip()!.click());

      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("We couldn't load this file")
      );
      // It will never scan, so the popover doesn't promise it.
      expect(document.body.textContent).not.toContain('until it scans');
      const buttons = [...document.body.querySelectorAll('button')].map((b) => b.textContent);
      expect(buttons).not.toContain('Rescan');
      expect(document.body.querySelector('a[href="/posts/55/edit"]')?.textContent).toBe(
        'Open post'
      );
      // The only way out, so it is the primary button.
      expect(document.body.querySelector('a[href="/posts/55/edit"]')).toHaveAttribute(
        'data-variant',
        'filled'
      );
    });

    // Control. Kills: treating every failed upload as unfinished.
    test('keeps the image and Rescan while the file loads', async () => {
      renderFailed({ scanReason: 'temporary' });
      await vi.waitFor(() => expect(scanFailedChip()).toBeDefined());

      expect(card().querySelector('[data-testid="cdn-mock"]')).not.toBeNull();
      expect(card().querySelector('[data-detail-link]')).not.toBeNull();
      await act(async () => scanFailedChip()!.click());
      await vi.waitFor(() =>
        expect([...document.body.querySelectorAll('button')].map((b) => b.textContent)).toContain(
          'Rescan'
        )
      );
      expect(document.body.querySelector('a[href="/posts/55/edit"]')).toHaveAttribute(
        'data-variant',
        'default'
      );
    });

    // Kills: reading any load error as a missing file.
    test('keeps Rescan on a video whose load fails', async () => {
      cdn.refuses = true;
      renderFailed({ type: MediaType.video, scanReason: 'temporary' });
      await vi.waitFor(() => expect(scanFailedChip()).toBeDefined());

      expect(card().textContent).not.toContain("Couldn't load this file");
      await act(async () => scanFailedChip()!.click());
      await vi.waitFor(() =>
        expect([...document.body.querySelectorAll('button')].map((b) => b.textContent)).toContain(
          'Rescan'
        )
      );
    });

    // Kills: hiding someone else's broken image behind the owner's placeholder.
    test("leaves another viewer's card as it was", async () => {
      cdn.refuses = true;
      renderFailed({ user: { id: 2, username: 'someone' } });
      await vi.waitFor(() => expect(card()).not.toBeNull());
      await act(async () => undefined);

      expect(card().querySelector('[data-testid="cdn-mock"]')).not.toBeNull();
      expect(card().textContent).not.toContain("Couldn't load this file");
    });
  });

  test('says nothing to anyone else', async () => {
    renderFailed({ scanFailure: 'permanent', user: { id: 2, username: 'someone' } });
    await vi.waitFor(() => expect(card()).not.toBeNull());
    await act(async () => undefined);
    expect(card().textContent).not.toContain('Scan failed');
    expect(scanFailedChip()).toBeUndefined();
  });

  test("says nothing on the owner's own scanned card", async () => {
    renderFailed({ ingestion: 'Scanned', nsfwLevel: 1 });
    await vi.waitFor(() => expect(card()).not.toBeNull());
    await act(async () => undefined);
    expect(card().textContent).not.toContain('Scan failed');
    expect(scanFailedChip()).toBeUndefined();
  });
});
