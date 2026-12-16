import type { ReactNode } from 'react';
import { describe, expect, test, vi } from 'vitest';

// The post page's first image is its largest paint: only it loads at once and at high priority.
// The real EdgeMedia renders the `<img>`, so this reads the attributes the browser acts on.

const image = (id: number) => ({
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
  eventDecoration: null,
});

type GuardProps = { children: (safe: boolean) => ReactNode };

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFeatureFlags: () => ({}),
}));
vi.mock('~/components/UserSettings/hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useCurrentUserSettings: () => ({}),
}));
vi.mock('~/components/ImageGuard/ImageGuard2', () => {
  const ImageGuard2 = ({ children }: GuardProps) => <>{children(true)}</>;
  ImageGuard2.BlurToggle = function BlurToggle() {
    return null;
  };
  const ImageGuardContent = ({ children }: GuardProps) => <>{children(true)}</>;
  return { ImageGuard2, ImageGuardContent };
});
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  RoutedDialogLink: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock('~/components/Sticker/StickerPlacementBatchProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  StickerPlacementBatchProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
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

import { renderWithProviders } from '../../../../test/component-setup';
import { PostImages } from '~/components/Post/Detail/PostImages';

/** Each post image's `<img>`, by the image id in its URL, with its loading attributes. */
function mountedImages() {
  return Array.from(document.querySelectorAll('img'))
    .map((img) => ({
      id: Number(/img-(\d+)\.jpeg/.exec(img.getAttribute('src') ?? '')?.[1]),
      loading: img.getAttribute('loading'),
      fetchpriority: img.getAttribute('fetchpriority'),
    }))
    .filter((img) => !Number.isNaN(img.id))
    .sort((a, b) => a.id - b.id);
}

const HIGH = { loading: 'eager', fetchpriority: 'high' };

describe('post page images', () => {
  test('the first image alone loads at once and at high priority', async () => {
    renderWithProviders(
      <PostImages postId={100} images={[image(11), image(12), image(13)] as never} />
    );

    await vi.waitFor(() => expect(mountedImages()).toHaveLength(3));
    const [first, ...rest] = mountedImages();
    expect(first).toEqual({ id: 11, ...HIGH });
    for (const img of rest) expect(img.fetchpriority, `image ${img.id}`).toBeNull();
    for (const img of rest) expect(img.loading, `image ${img.id}`).not.toBe('eager');
  });

  test('a text block above the first image does not take its priority', async () => {
    // A storyline text placed before the post's first image.
    const text = { id: 7, postId: 100, index: -1, nsfwLevel: 1, content: '' };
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

    await vi.waitFor(() => expect(mountedImages()).toHaveLength(2));
    // The text really is the page's first item, above the first image.
    const textBlock = document.querySelector('[data-text-id="7"]')!;
    const firstImg = document.querySelector('img[src*="img-21.jpeg"]')!;
    expect(textBlock.compareDocumentPosition(firstImg) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(mountedImages()).toEqual([
      { id: 21, ...HIGH },
      expect.objectContaining({ id: 22, fetchpriority: null }),
    ]);
  });
});
