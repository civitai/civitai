import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

// Browser mode only: needs a real layout.

const HAT_URL =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M5 0L10 10H0z" fill="#e64980"/></svg>'
  );

const image = (id: number, hatted = false) => ({
  id,
  type: 'image',
  url: `img-${id}.jpeg`,
  name: null,
  width: 600,
  height: 400,
  hasMeta: false,
  metadata: {},
  reactions: [],
  stats: {},
  user: { id: 9 },
  eventDecoration: hatted
    ? { id: 1, data: { type: 'hat', event: 'birthday2026', url: 'HAT' } }
    : null,
});

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFeatureFlags: () => ({}),
}));
vi.mock('~/components/UserSettings/hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useCurrentUserSettings: () => ({}),
}));
vi.mock('~/components/Cosmetics/EventDecoration/WornHatPopover', () => ({
  WornHatPopover: ({ children }: any) => <span>{children}</span>,
}));
vi.mock('~/components/EdgeMedia/EdgeMedia', () => ({
  EdgeMedia: ({
    imageId,
    className,
    priority,
  }: {
    imageId?: number;
    className?: string;
    priority?: boolean;
  }) =>
    imageId == null ? (
      <img src={HAT_URL} className={className} alt="" />
    ) : (
      <div
        data-testid="media"
        data-image-id={imageId}
        data-priority={priority ? 'yes' : 'no'}
        className="size-full bg-slate-600"
      />
    ),
}));
vi.mock('~/components/ImageGuard/ImageGuard2', () => {
  const ImageGuard2 = ({ children }: any) => <>{children(true)}</>;
  ImageGuard2.BlurToggle = function BlurToggle() {
    return <span data-testid="blur-toggle" />;
  };
  const ImageGuardContent = ({ children }: any) => <>{children(true)}</>;
  return { ImageGuard2, ImageGuardContent };
});
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  RoutedDialogLink: ({ children }: any) => <a>{children}</a>,
}));
vi.mock('~/components/Sticker/StickerPlacementBatchProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  StickerPlacementBatchProvider: ({ children }: any) => <>{children}</>,
}));
vi.mock('~/components/Ads/AdPlacements', () => ({ AdPostBanner: () => null }));
vi.mock('~/components/ImageHash/ImageHash', () => ({ MediaHash: () => null }));
vi.mock('~/components/Reaction/Reactions', () => ({ Reactions: () => null }));
vi.mock('~/components/Image/ContextMenu/ImageContextMenu', () => ({
  ImageContextMenu: () => null,
}));
vi.mock('~/components/Image/Meta/ImageMetaPopover', () => ({ ImageMetaPopover2: () => null }));
vi.mock('~/components/Post/Detail/PostContestCollectionInfoAlert', () => ({
  PostContestCollectionInfoAlert: () => null,
}));

import '~/styles/globals.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { PostImages } from '~/components/Post/Detail/PostImages';

const rect = (el: Element | null | undefined) => el!.getBoundingClientRect();
const hats = () => [...document.querySelectorAll('button[data-event-decoration="hat"]')];

// The hat is really visible past the card's edge: the topmost element at a point inside its
// overhang is the hat, so a clipping ancestor (which bounding rects ignore) turns this red.
function expectOverhangVisible(hat: Element) {
  const r = hat.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 8);
  expect(hit?.closest('button[data-event-decoration="hat"]')).toBe(hat);
}

describe('a hat on a post page image', () => {
  test('hangs past the picture corner', async () => {
    await page.viewport(1100, 800);
    renderWithProviders(
      <div data-testid="root" style={{ width: 800, margin: '80px 100px' }}>
        <PostImages postId={100} images={[image(1), image(2, true)] as any} />
      </div>
    );
    await vi.waitFor(() => expect(hats()).toHaveLength(1));
    const h = hats()[0];
    const media = [...document.querySelectorAll('[data-testid="media"]')][1];
    expectOverhangVisible(h);
    expect(rect(media).top - rect(h).top).toBeGreaterThanOrEqual(34);
    expect(rect(media).left - rect(h).left).toBeGreaterThanOrEqual(24);
  });
});

describe('a ?text= link on the post page', () => {
  // 21 images, then a text after the last: past the 20 items the page shows before Load more.
  const images = Array.from({ length: 21 }, (_, i) => ({ ...image(i + 1), index: i }));
  // No words: the block draws its placeholder, so the page's rich-text renderer stays out of this.
  const late = { id: 7, postId: 100, index: 20, nsfwLevel: 1, content: '' };
  const block = () => document.querySelector('[data-text-id="7"]');

  test('shows a text past the fold, scrolls to it and outlines it', async () => {
    const scrolled: Element[] = [];
    const spy = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(function (this: Element) {
        scrolled.push(this);
      });
    renderWithProviders(
      <PostImages postId={100} images={images as any} texts={[late]} linkedTextId={7} />
    );
    await vi.waitFor(() => expect(block()).not.toBeNull());
    expect(scrolled).toEqual([block()]);
    expect(getComputedStyle(block()!).outlineStyle).toBe('solid');
    spy.mockRestore();
  });

  test('without the link that text waits behind Load more', async () => {
    renderWithProviders(<PostImages postId={100} images={images as any} texts={[late]} />);
    await expect.element(page.getByText(/Load 2 more items/)).toBeVisible();
    expect(block()).toBeNull();
  });
});

// The post's first image heads the page and is usually its largest paint: it alone is `priority`
// (EdgeMedia then loads it at once and at high fetch priority).
describe('the first image on the post page', () => {
  const priorities = () =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="media"]')].map((media) => [
      Number(media.dataset.imageId),
      media.dataset.priority,
    ]);

  test('alone is priority', async () => {
    renderWithProviders(
      <PostImages postId={100} images={[image(11), image(12), image(13)] as never} />
    );
    await vi.waitFor(() => expect(priorities()).toHaveLength(3));
    expect(priorities()).toEqual([
      [11, 'yes'],
      [12, 'no'],
      [13, 'no'],
    ]);
  });

  test('keeps it under a text block placed above it', async () => {
    const text = { id: 8, postId: 100, index: -1, nsfwLevel: 1, content: '' };
    renderWithProviders(
      <PostImages
        postId={100}
        images={
          [
            { ...image(21), postId: 100, index: 0 },
            { ...image(22), postId: 100, index: 1 },
          ] as never
        }
        texts={[text]}
      />
    );
    await vi.waitFor(() => expect(priorities()).toHaveLength(2));
    // The text really is the page's first item, above the first image.
    const textBlock = document.querySelector('[data-text-id="8"]')!;
    const firstMedia = document.querySelector('[data-image-id="21"]')!;
    expect(textBlock.compareDocumentPosition(firstMedia) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(priorities()).toEqual([
      [21, 'yes'],
      [22, 'no'],
    ]);
  });
});
