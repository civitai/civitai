import type * as CardStickerOverlayModule from '~/components/Sticker/CardStickerOverlay';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type * as BrowserSettingsModule from '~/providers/BrowserSettingsProvider';
import type * as ImagesProviderModule from '~/components/Image/Providers/ImagesProvider';

// The component project loads no global stylesheet, so Tailwind — including
// preflight's `box-sizing: border-box` — is inert unless a test imports it.
// Without this the card's footer measures 16px WIDER than the card and every
// utility class in the footer row is dead, which is a different layout from the
// one that ships. The wrap assertion below is only meaningful with it.
import '~/styles/globals.css';

const features = { stickerPlacement: false, imageCardInfoButton: false, imageGeneration: false };
// The real badge renders null for an image with no stickers; the tip-row tests flip this.
const stickerBadge = { renders: true };

// Both provider mocks spread the real module. The card's import graph reaches other exports of
// each (`useOptionalFeatureFlags` via the impression hook, `useAutoplayGifs` via the nameplate),
// and a hand-listed mock that omits one fails the whole file at import, collecting 0 tests.
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => features,
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof Trpc>()), trpc: makeTrpcProxy() };
});
vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ id: 1, isModerator: false, muted: false, filePreferences: {} }),
}));
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsModule>()),
  useBrowsingSettings: <T,>(selector: (state: { autoplayGifs: boolean }) => T) =>
    selector({ autoplayGifs: false }),
}));
vi.mock('~/components/Image/Providers/ImagesProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof ImagesProviderModule>()),
  useImagesContext: () => ({ getImages: () => [] }),
}));
vi.mock('~/components/Image/ContextMenu/ImageContextMenu', () => ({
  ImageContextMenu: () => null,
}));
vi.mock('~/components/Image/Remix/CardRemixButton', () => ({ CardRemixButton: () => null }));
vi.mock('~/components/ImageGuard/ImageGuard2', () => {
  function ImageGuard2({ children }: { children: (safe: boolean) => ReactNode }) {
    return <>{children(true)}</>;
  }
  ImageGuard2.BlurToggle = function BlurToggle() {
    return null;
  };
  return { ImageGuard2 };
});
vi.mock('~/components/LoginPopover/LoginPopover', () => ({
  LoginPopover: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('~/components/Sticker/StickerPlacementCardBadge', () => ({
  StickerPlacementCardBadge: () =>
    stickerBadge.renders ? (
      <button data-testid="sticker-badge" style={{ height: 26 }}>
        stickers
      </button>
    ) : null,
}));
vi.mock('~/components/Sticker/CardStickerOverlay', async (importOriginal) => ({
  ...(await importOriginal<typeof CardStickerOverlayModule>()),
  CardStickerOverlay: () => null,
}));
vi.mock('~/components/Buzz/InteractiveTipBuzzButton', () => ({
  InteractiveTipBuzzButton: ({ children }: { children: ReactNode }) => <>{children}</>,
  useBuzzTippingStore: () => 0,
}));

import { ImageCard } from './ImageCard';
import { EmbedRow } from '~/components/CivitaiEmbed/CivitaiEmbedBlock';
import { TypographyStylesWrapper } from '~/components/TypographyStylesWrapper/TypographyStylesWrapper';
import rteClasses from '~/components/RichTextEditor/RichTextEditorComponent.module.scss';
import articleBodyClasses from '~/components/RichTextEditor/ArticleBody.module.scss';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { renderWithProviders, LOADABLE_IMAGE_DATA_URI } from '../../../test/component-setup';
import { cleanup } from 'vitest-browser-react';
import { MediaType } from '~/shared/utils/prisma/enums';
import { page, userEvent } from 'vitest/browser';
import mantineLayerCss from '@mantine/core/styles.layer.css?raw';

// The two column widths the featured/home grid lays out (HomeBlock.module.scss:
// 336px, and 296px in the three narrower rules).
const CARD_WIDTH = 336;
const NARROW_CARD_WIDTH = 296;

function imageData(counts: number, poi = false, framed = false) {
  return {
    id: 1,
    url: LOADABLE_IMAGE_DATA_URI,
    type: MediaType.image,
    name: 'card.png',
    metadata: null,
    nsfwLevel: 1,
    width: 700,
    height: 900,
    hasMeta: true,
    poi,
    cosmetic: framed
      ? { data: { cssFrame: 'linear-gradient(135deg, #f5d36b, #b8860b)' } }
      : undefined,
    reactions: [],
    user: { id: 2, username: 'someone' },
    stats: {
      likeCountAllTime: counts,
      dislikeCountAllTime: 0,
      heartCountAllTime: counts,
      laughCountAllTime: counts,
      cryCountAllTime: counts,
      tippedAmountCountAllTime: counts,
    },
  } as any;
}

const onCardClick = vi.fn();

async function renderCard(counts: number, width: number = CARD_WIDTH, poi = false) {
  renderWithProviders(
    <IntersectionObserverProvider>
      <div data-testid="card-root" style={{ width }} onClick={onCardClick}>
        <ImageCard data={imageData(counts, poi)} />
      </div>
    </IntersectionObserverProvider>
  );
  await vi.waitFor(() => {
    expect(document.body.querySelectorAll('[aria-label$="reaction"]').length).toBeGreaterThan(0);
  });
}

function reactionBarOverflow() {
  const bar = document.body.querySelector('[aria-label$="reaction"]')!.parentElement!;
  const card = document.querySelector('[data-testid="card-root"]')!;
  return bar.getBoundingClientRect().right - card.getBoundingClientRect().right;
}

function reactionLabels() {
  return [...document.body.querySelectorAll('[aria-label$="reaction"]')].map(
    (b) => (b as HTMLElement).innerText
  );
}

function infoButtons() {
  return document.body.querySelectorAll('.tabler-icon-info-circle');
}

afterEach(() => {
  features.imageCardInfoButton = false;
  features.stickerPlacement = false;
  stickerBadge.renders = true;
});

describe('ImageCard info button', () => {
  test('is hidden while the flag is off, even when the image has metadata', async () => {
    await renderCard(1455);

    expect(infoButtons()).toHaveLength(0);
  });

  test('comes back when the flag is on', async () => {
    features.imageCardInfoButton = true;
    await renderCard(1455);

    expect(infoButtons()).toHaveLength(1);
  });
});

// Reported 2026-08-14 (ClickUp 868krjmvv): on the featured grid, reaction counts of four digits
// were clipped at the card edge (a count cropped to "1,16").
describe('ImageCard action row counts', () => {
  test.each([NARROW_CARD_WIDTH, CARD_WIDTH, 420, 450])(
    'abbreviates every count and fits the card at %ipx',
    async (width) => {
      await renderCard(1455, width);
      expect(reactionBarOverflow()).toBeLessThanOrEqual(0);
      expect(reactionLabels()).toEqual(Array(4).fill(expect.stringContaining('1.5K')));
    }
  );

  test.each([NARROW_CARD_WIDTH, 420, 450])(
    'abbreviates six-digit counts and fits at %ipx',
    async (width) => {
      await renderCard(123456, width);
      expect(reactionBarOverflow()).toBeLessThanOrEqual(0);
      expect(reactionLabels()).toEqual(Array(4).fill(expect.stringContaining('123.5K')));
    }
  );
});

// Reported 2026-11-02 (hq:image_cards_reaction_58hs): a gold-framed card showed "1K" in a bar
// spanning the row while the unframed card beside it showed "1,082" in a content-width bar. The
// frame's padding narrows the footer, and the old per-row container query picked the count form
// and the bar width from that width. Two cards with the same counts must lay out the same.
describe('ImageCard cosmetic frame', () => {
  test.each([NARROW_CARD_WIDTH, 320, CARD_WIDTH, 358, 420])(
    'framed and unframed cards show the same counts in a content-width bar at %ipx',
    async (width) => {
      renderWithProviders(
        <IntersectionObserverProvider>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width }}>
            {[false, true].map((framed) => (
              <div key={String(framed)} data-testid={framed ? 'framed' : 'plain'} style={{ width }}>
                <ImageCard data={imageData(1082, false, framed)} />
              </div>
            ))}
          </div>
        </IntersectionObserverProvider>
      );
      await vi.waitFor(() => {
        expect(document.body.querySelectorAll('[aria-label$="reaction"]')).toHaveLength(8);
      });
      const measure = (id: string) => {
        const root = document.querySelector(`[data-testid="${id}"]`)!;
        const buttons = [...root.querySelectorAll('[aria-label$="reaction"]')];
        const bar = buttons[0].parentElement!;
        const natural = buttons.reduce((sum, b) => sum + b.getBoundingClientRect().width, 0);
        return {
          labels: buttons.map((b) => (b as HTMLElement).innerText.split('\n').filter(Boolean)[1]),
          // How far the frame pushes the footer in from the card's edge.
          inset: buttons[0].getBoundingClientRect().left - root.getBoundingClientRect().left,
          // Slack of one 2px gap per button; a bar stretched across the row is far past it.
          stretch: bar.getBoundingClientRect().width - natural - 2 * buttons.length,
        };
      };
      const plain = measure('plain');
      const framed = measure('framed');
      expect(plain.labels).toEqual(Array(4).fill('1.1K'));
      expect(framed.labels).toEqual(plain.labels);
      expect(plain.stretch).toBeLessThanOrEqual(0);
      expect(framed.stretch).toBeLessThanOrEqual(0);
      // Control: the frame really narrows the footer here, so the equal results above are earned.
      expect(framed.inset).toBeGreaterThan(plain.inset);
    }
  );
});

// The Buzz tip is its own element in the action row, not part of the reaction bar. It sits under
// the reactions on a narrow card and beside them on a wide one.
describe('ImageCard Buzz tip placement', () => {
  const TIP_ROW_WIDTHS = [NARROW_CARD_WIDTH, 420];

  function rects() {
    const bolt = document.body.querySelector('.tabler-icon-bolt');
    const bar = document.body
      .querySelector('[aria-label$="reaction"]')!
      .parentElement!.getBoundingClientRect();
    const sticker = document.body
      .querySelector('[data-testid="sticker-badge"]')
      ?.getBoundingClientRect();
    const card = document.querySelector('[data-testid="card-root"]')!.getBoundingClientRect();
    return { tip: bolt?.getBoundingClientRect(), sticker, bar, card };
  }

  test.each([7, 1455, 12345])(
    'is under the reactions on a narrow card, counts %i',
    async (counts) => {
      await renderCard(counts, NARROW_CARD_WIDTH);
      const { tip, bar } = rects();
      expect(tip!.top).toBeGreaterThanOrEqual(bar.bottom);
      expect(Math.abs(tip!.left - bar.left)).toBeLessThan(8);
    }
  );

  test.each([7, 342])('is beside the reactions on a 420px card, counts %i', async (counts) => {
    features.stickerPlacement = true;
    features.imageCardInfoButton = true;
    await renderCard(counts, 420);
    const { tip, bar, sticker, card } = rects();
    const info = infoButtons()[0].getBoundingClientRect();
    const mid = (r: DOMRect) => r.top + r.height / 2;

    expect(tip!.left).toBeGreaterThanOrEqual(bar.right - 1);
    expect(Math.abs(mid(tip!) - (bar.top + bar.height / 2))).toBeLessThan(4);
    expect(Math.abs(mid(sticker!) - mid(tip!))).toBeLessThan(4);
    expect(Math.abs(mid(info) - mid(tip!))).toBeLessThan(4);
    expect(info.right).toBeLessThanOrEqual(card.right);
  });

  // Five-digit counts fill the line, so the badges wrap under the bar.
  test('wraps the badges under the reactions when five-digit counts fill the line', async () => {
    features.stickerPlacement = true;
    await renderCard(12345, 420);
    const { bar, sticker, card } = rects();
    expect(sticker!.top).toBeGreaterThanOrEqual(bar.bottom);
    expect(sticker!.right).toBeLessThanOrEqual(card.right);
  });

  test('footer controls are compact: 22px bars, one line at 420px, two on a narrow card', async () => {
    await renderCard(1455, 420);
    const wide = rects();
    expect(wide.bar.height).toBe(22);
    expect(
      Math.abs(wide.tip!.top + wide.tip!.height / 2 - (wide.bar.top + wide.bar.height / 2))
    ).toBeLessThan(4);
    await cleanup();

    await renderCard(1455, NARROW_CARD_WIDTH);
    const narrow = rects();
    expect(narrow.bar.height).toBe(22);
    expect(narrow.tip!.top).toBeGreaterThanOrEqual(narrow.bar.bottom);
  });

  test.each(TIP_ROW_WIDTHS)(
    'shares its line with the sticker badge and info button at %ipx',
    async (width) => {
      features.stickerPlacement = true;
      features.imageCardInfoButton = true;
      await renderCard(7, width);
      const { tip, sticker } = rects();
      const info = infoButtons()[0].getBoundingClientRect();

      expect(
        Math.abs(tip!.top + tip!.height / 2 - (sticker!.top + sticker!.height / 2))
      ).toBeLessThan(8);
      expect(Math.abs(info.top + info.height / 2 - (tip!.top + tip!.height / 2))).toBeLessThan(8);
      expect(sticker!.left).toBeGreaterThan(tip!.right);
    }
  );

  // Reported 2026-11-02: with a sticker badge on one card and not its neighbour, the reactions sat
  // at different heights across a grid row.
  test.each([NARROW_CARD_WIDTH, CARD_WIDTH, 380, 420])(
    'keeps the reactions the same distance from the card bottom with or without a sticker badge at %ipx',
    async (width) => {
      features.stickerPlacement = true;
      // At 420px five-digit counts wrap the badge to its own line, which moves the bar.
      for (const counts of width === 420 ? [7, 1455] : [7, 1455, 12345]) {
        stickerBadge.renders = true;
        await renderCard(counts, width);
        const withSticker = rects();
        expect(withSticker.sticker).toBeDefined();
        await cleanup();

        stickerBadge.renders = false;
        await renderCard(counts, width);
        const without = rects();
        expect(without.sticker).toBeUndefined();
        expect(without.card.bottom - without.bar.bottom).toBeCloseTo(
          withSticker.card.bottom - withSticker.bar.bottom,
          0
        );
        await cleanup();
      }
    }
  );

  test('the reaction bar is content-width, not the whole row', async () => {
    await renderCard(7, NARROW_CARD_WIDTH);
    const narrow = rects();
    expect(narrow.bar.width).toBeLessThan(narrow.card.width - 100);
  });

  test('a card with no tip, no stickers and no info button has no second line', async () => {
    features.stickerPlacement = true;
    stickerBadge.renders = false;
    await renderCard(7, NARROW_CARD_WIDTH, true);
    const tipRow = document.body.querySelector('[aria-label$="reaction"]')!.parentElement!
      .parentElement!.nextElementSibling as HTMLElement;
    const bar = document.body.querySelector('[aria-label$="reaction"]')!.parentElement!;
    const gapBelowBar = () =>
      document.querySelector('[data-testid="card-root"]')!.getBoundingClientRect().bottom -
      bar.getBoundingClientRect().bottom;
    const before = gapBelowBar();

    expect(document.body.querySelector('.tabler-icon-bolt')).toBeNull();
    expect(getComputedStyle(tipRow).display).toBe('none');
    expect(tipRow.getBoundingClientRect().height).toBe(0);
    tipRow.remove();
    expect(gapBelowBar()).toBe(before);
  });

  test('a card with only the info button keeps it on the second line', async () => {
    features.imageCardInfoButton = true;
    stickerBadge.renders = false;
    await renderCard(7, NARROW_CARD_WIDTH, true);
    const { bar, card } = rects();
    const info = infoButtons()[0].getBoundingClientRect();

    expect(info.top).toBeGreaterThanOrEqual(bar.bottom);
    expect(info.right).toBeLessThanOrEqual(card.right);
  });

  test('a card with only a sticker badge keeps the badge on the second line', async () => {
    features.stickerPlacement = true;
    await renderCard(7, NARROW_CARD_WIDTH, true);
    const { sticker, bar, card } = rects();

    expect(sticker!.top).toBeGreaterThanOrEqual(bar.bottom);
    expect(sticker!.right).toBeLessThanOrEqual(card.right);
  });

  // Outside the reaction bar the tip lost the bar's click guard; without its own, a tap on the
  // tip would open the image instead of tipping.
  test('a tap on the tip does not reach the card', async () => {
    await renderCard(1455, NARROW_CARD_WIDTH);
    onCardClick.mockClear();

    (document.body.querySelector('.tabler-icon-bolt') as SVGElement).dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true })
    );

    expect(onCardClick).not.toHaveBeenCalled();
  });
});

// The article body's own img/video rules must not reach the media inside embedded cards.

function canvasUrl(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d')!.fillRect(0, 0, width, height);
  return canvas.toDataURL();
}

const cases = [
  // A video with no source loaded is 300x150: landscape, the shape testers saw break.
  { name: 'a landscape video', type: MediaType.video, width: 1920, height: 1080, url: 'clip.mp4' },
  {
    name: 'a portrait image',
    type: MediaType.image,
    width: 700,
    height: 900,
    url: canvasUrl(70, 90),
  },
];

describe('ImageCard embedded in an article body', () => {
  test.each(cases)('$name fills its card', async ({ type, width, height, url }) => {
    const data = {
      ...imageData(10),
      id: 31,
      type,
      width,
      height,
      url,
      user: {
        id: 2,
        username: 'someone',
        cosmetics: [
          {
            cosmetic: {
              id: 5,
              type: 'Badge',
              name: 'Gold badge',
              data: { url: canvasUrl(32, 32) },
            },
          },
        ],
      },
    };
    renderWithProviders(
      <IntersectionObserverProvider>
        <div data-testid="pointer-rest" className="h-4 w-full" />
        {/* The same card at the same width, outside the article. */}
        <EmbedRow count={3}>
          <div data-testid="feed" className="w-full min-w-0">
            <ImageCard data={data} />
          </div>
        </EmbedRow>
        <TypographyStylesWrapper
          className={`${rteClasses.htmlRenderer} ${articleBodyClasses.articleBody}`}
        >
          <div>
            <EmbedRow count={3}>
              <div data-testid="embed" className="w-full min-w-0">
                <ImageCard data={data} />
              </div>
            </EmbedRow>
          </div>
        </TypographyStylesWrapper>
      </IntersectionObserverProvider>
    );
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="embed"] :is(video, img)')).not.toBeNull()
    );
    const embed = document.querySelector('[data-testid="embed"]')!;
    // The real pointer stays wherever earlier browser tests left it. Over this card, the hover
    // zoom (scale 1.05) lifts the media's top 6.5px above the card's.
    await userEvent.hover(page.getByTestId('pointer-rest'));
    // Measured once the layout settles: the media and the badge load after the element mounts.
    await vi.waitFor(() => {
      const card = embed.firstElementChild!.getBoundingClientRect();
      const media = embed.querySelector('video, img')!.getBoundingClientRect();
      expect(Math.abs(media.top - card.top)).toBeLessThan(1);
    });
    // The creator's badge is laid out as on a feed card: none of the article's image spacing.
    const badgeBox = (root: string) => {
      const style = getComputedStyle(
        document.querySelector(`[data-testid="${root}"] img[alt="Gold badge"]`)!
      );
      return [style.marginTop, style.marginBottom, style.maxWidth];
    };
    expect(badgeBox('embed')).toEqual(badgeBox('feed'));
  });
});

// getEdgeUrl rewrites a data: URL into an edge path that never loads; a blob: URL passes through.
async function blobUrl(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d')!.fillRect(0, 0, width, height);
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!)));
  return URL.createObjectURL(blob);
}

describe('ImageCard creator line', () => {
  test('a name with a badge sits level with one without', async () => {
    const badge = await blobUrl(32, 32);
    const badged = {
      ...imageData(10),
      id: 51,
      user: {
        id: 2,
        username: 'badged',
        cosmetics: [
          { cosmetic: { id: 5, type: 'Badge', name: 'Gold badge', data: { url: badge } } },
        ],
      },
    };
    const plain = { ...imageData(10), id: 52, user: { id: 3, username: 'plain' } };
    renderWithProviders(
      <IntersectionObserverProvider>
        <EmbedRow count={3}>
          {[badged, plain].map((data) => (
            <div key={data.id} data-testid={data.user.username} className="w-full min-w-0">
              <ImageCard data={data} />
            </div>
          ))}
        </EmbedRow>
      </IntersectionObserverProvider>
    );
    const badgeImg = () =>
      document.querySelector<HTMLImageElement>('[data-testid="badged"] img[alt="Gold badge"]');
    await vi.waitFor(() => expect(badgeImg()?.complete && badgeImg()!.naturalWidth).toBe(32));
    const nameFromBottom = (username: string) => {
      const cell = document.querySelector(`[data-testid="${username}"]`)!;
      const name = [...cell.querySelectorAll('p')].find((p) => p.textContent === username)!;
      return cell.getBoundingClientRect().bottom - name.getBoundingClientRect().bottom;
    };
    // CONTROL: the badge is drawn at full size, taller than the name pill.
    expect(badgeImg()!.getBoundingClientRect().height).toBe(28);
    expect(nameFromBottom('badged')).toBe(nameFromBottom('plain'));
  });
});

// A local font with an inflated ascent stands in for an emoji font that draws past its line box.
describe('ImageCard reaction emoji', () => {
  test('a glyph taller than its line box is not clipped inside the card', async () => {
    // This tier loads no Mantine CSS, and the clip is Mantine's: Button and its label are
    // overflow:hidden there. The layered sheet is the one the app ships (_app.tsx).
    const style = document.createElement('style');
    style.textContent = `${mantineLayerCss}
      @font-face { font-family: 'TallAscent'; src: local('DejaVu Sans'), local('Liberation Sans'), local('Noto Sans'), local('Arial'), local('Helvetica'); ascent-override: 180%; descent-override: 20%; }`;
    document.head.append(style);
    try {
      renderWithProviders(
        <IntersectionObserverProvider>
          <div data-testid="card" style={{ width: CARD_WIDTH, fontFamily: 'TallAscent' }}>
            <ImageCard data={imageData(10)} />
          </div>
        </IntersectionObserverProvider>
      );
      await vi.waitFor(() =>
        expect(document.querySelectorAll('[aria-label$="reaction"]').length).toBeGreaterThan(0)
      );
      await document.fonts.ready;
      const button = document.querySelector('[aria-label="Like reaction"]')!;
      const emoji = button.querySelector('p')!;
      const range = document.createRange();
      range.selectNodeContents(emoji);
      const glyph = range.getBoundingClientRect();
      // CONTROLS: Mantine's sheet applied (its label rule sets nowrap), and the stand-in font does
      // overflow the emoji's line box.
      expect(getComputedStyle(emoji.parentElement!).whiteSpace).toBe('nowrap');
      expect(glyph.top).toBeLessThan(emoji.getBoundingClientRect().top - 2);
      // Every clipping box between the glyph and the card: the button, its label, the reactions row.
      const card = document.querySelector('[data-testid="card"]')!;
      for (let el = emoji.parentElement; el && el !== card; el = el.parentElement) {
        if (getComputedStyle(el).overflowY !== 'visible') {
          const clip = el.getBoundingClientRect();
          expect.soft(glyph.top, el.className).toBeGreaterThanOrEqual(clip.top - 0.5);
          expect.soft(glyph.bottom, el.className).toBeLessThanOrEqual(clip.bottom + 0.5);
        }
      }
    } finally {
      style.remove();
    }
  });
});

// The article's type scale and paragraph spacing must not reach a card's creator line or reactions.
describe('ImageCard text embedded in an article body', () => {
  test('sits as it does in a feed: creator line with a badge, and the reactions row', async () => {
    const data = {
      ...imageData(10),
      id: 41,
      url: canvasUrl(70, 90),
      user: {
        id: 2,
        username: 'someone',
        cosmetics: [
          {
            cosmetic: {
              id: 5,
              type: 'Badge',
              name: 'Gold badge',
              data: { url: canvasUrl(32, 32) },
            },
          },
        ],
      },
    };
    renderWithProviders(
      <IntersectionObserverProvider>
        <EmbedRow count={3}>
          <div data-testid="feed" className="w-full min-w-0">
            <ImageCard data={data} />
          </div>
        </EmbedRow>
        <TypographyStylesWrapper
          className={`${rteClasses.htmlRenderer} ${articleBodyClasses.articleBody}`}
        >
          <p data-testid="article-text">An article paragraph.</p>
          <p>Another one.</p>
          <EmbedRow count={3}>
            <div data-testid="embed" className="w-full min-w-0">
              <ImageCard data={data} />
            </div>
          </EmbedRow>
        </TypographyStylesWrapper>
      </IntersectionObserverProvider>
    );
    await vi.waitFor(() =>
      expect(
        document.querySelectorAll('[data-testid="embed"] [aria-label$="reaction"]').length
      ).toBeGreaterThan(0)
    );
    const layout = (root: string) => {
      const card = document.querySelector(`[data-testid="${root}"]`)!;
      const name = [...card.querySelectorAll('p')].find((p) => p.textContent === 'someone')!;
      const reaction = card.querySelector('[aria-label$="reaction"]')!;
      const [emoji] = reaction.querySelectorAll('p');
      return {
        nameHeight: name.getBoundingClientRect().height,
        nameFont: getComputedStyle(name).fontSize,
        reactionHeight: +reaction.getBoundingClientRect().height.toFixed(2),
        emojiMarginBottom: getComputedStyle(emoji).marginBottom,
        linkDecoration: getComputedStyle(card.querySelector('a')!).textDecorationLine,
      };
    };
    expect(layout('embed')).toEqual(layout('feed'));

    // CONTROL: the article's own paragraphs keep the article's spacing and type scale.
    const paragraph = getComputedStyle(document.querySelector('[data-testid="article-text"]')!);
    const cardName = layout('feed').nameFont;
    expect(paragraph.fontSize).not.toBe(cardName);
    expect(parseFloat(paragraph.marginBottom)).toBeCloseTo(parseFloat(paragraph.fontSize) * 1.2, 1);
  });
});

describe('ImageCard video in an article embed', () => {
  const renderVideo = (playInPlace?: boolean) =>
    renderWithProviders(
      <IntersectionObserverProvider>
        <div style={{ width: CARD_WIDTH }}>
          <ImageCard
            data={{
              ...imageData(1),
              type: MediaType.video,
              url: '00000001-0000-4000-8000-000000000000',
            }}
            playInPlace={playInPlace}
          />
        </div>
      </IntersectionObserverProvider>
    );
  const cardVideo = async () => {
    await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    return document.querySelector('video')!;
  };

  test('plays where it sits, outside the viewer link', async () => {
    renderVideo(true);
    expect((await cardVideo()).closest('a')).toBeNull();
  });

  test('in a feed it still opens the viewer', async () => {
    renderVideo();
    expect((await cardVideo()).closest('a')).not.toBeNull();
  });
});

// Reported 2026-12-03 (Firefox, then reproduced in Chromium): with the app's Mantine sheet loaded, the
// article's typography gave an embedded card's reaction emoji a paragraph margin and its creator badge
// an image margin, lifting the emoji off its count and a badged name above an unbadged one.
describe('ImageCard embedded in an article, with the Mantine sheet the app ships', () => {
  test('lines up its reactions and creator names as a feed card does', async () => {
    const style = document.createElement('style');
    style.textContent = mantineLayerCss;
    document.head.append(style);
    try {
      const badge = await blobUrl(32, 32);
      const card = (id: number, username: string, badged: boolean) => ({
        ...imageData(10),
        id,
        user: {
          id,
          username,
          cosmetics: badged
            ? [{ cosmetic: { id: 5, type: 'Badge', name: 'Gold badge', data: { url: badge } } }]
            : [],
        },
      });
      const row = (prefix: string) =>
        [card(1, `${prefix}-plain`, false), card(2, `${prefix}-badged`, true)].map((data) => (
          <div key={data.id} data-testid={data.user.username} className="w-full min-w-0">
            <ImageCard data={data} />
          </div>
        ));
      renderWithProviders(
        <IntersectionObserverProvider>
          <EmbedRow count={3}>{row('feed')}</EmbedRow>
          <TypographyStylesWrapper
            className={`${rteClasses.htmlRenderer} ${articleBodyClasses.articleBody}`}
          >
            <p data-testid="article-paragraph">Text before the embed.</p>
            <div data-type="civitaiEmbed">
              <EmbedRow count={3}>{row('embed')}</EmbedRow>
            </div>
            <p>Text after it.</p>
          </TypographyStylesWrapper>
        </IntersectionObserverProvider>
      );
      const badges = () => document.querySelectorAll<HTMLImageElement>('img[alt="Gold badge"]');
      await vi.waitFor(() => {
        expect(badges()).toHaveLength(2);
        for (const img of badges()) expect(img.complete && img.naturalWidth).toBe(32);
      });

      const layout = (username: string) => {
        const cell = document.querySelector(`[data-testid="${username}"]`)!;
        const bottom = cell.getBoundingClientRect().bottom;
        const name = [...cell.querySelectorAll('p')].find((p) => p.textContent === username)!;
        const like = cell.querySelector('[aria-label="Like reaction"]')!;
        const [emoji, count] = like.querySelectorAll('p');
        const mid = (el: Element) => {
          const r = el.getBoundingClientRect();
          return r.top + r.height / 2;
        };
        return {
          nameFromBottom: +(bottom - name.getBoundingClientRect().bottom).toFixed(2),
          emojiOffCount: Math.round(mid(emoji) - mid(count)),
        };
      };

      // CONTROL: the article's paragraph spacing is in force around the embed.
      const paragraph = document.querySelector('[data-testid="article-paragraph"]')!;
      expect(parseFloat(getComputedStyle(paragraph).marginBottom)).toBeGreaterThan(0);

      expect(layout('embed-plain')).toEqual(layout('feed-plain'));
      expect(layout('embed-badged')).toEqual(layout('feed-badged'));
      expect(layout('embed-badged').nameFromBottom).toBe(layout('embed-plain').nameFromBottom);
      expect(layout('embed-plain').emojiOffCount).toBe(0);
    } finally {
      style.remove();
    }
  });
});
