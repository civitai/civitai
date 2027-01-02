import type { ReactElement } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  imageDetailMainImage,
  imageDetailMainImageUrl,
} from '~/components/Image/DetailV2/image-detail-main-media';
import { env } from '~/env/client';
import { renderWithProviders } from '../../../../test/component-setup';

/**
 * The shell of `/images/[imageId]` preloads its main image by the URL `imageDetailMainImageUrl`
 * computes (the page data's `X-Civ-Main-Image` header). A preload saves anything only if the
 * `<img>` the carousel then renders asks for the very same URL; a different one is a second
 * download. So this
 * renders the REAL carousel, `EdgeMedia` and `EdgeImage`, and compares the `src` the element got
 * with the helper's answer, and with the URL written out.
 *
 * The guard is stubbed to "show": which viewers see the media is `imageDetailPreloadUrl`'s
 * question, pinned with the endpoint (`image-detail.endpoint.test.ts`). Here it is only the URL.
 */

vi.mock('~/components/ImageGuard/ImageGuard2', async (o) => ({
  ...(await o<object>()),
  ImageGuardContent: ({ children }: { children: (show: boolean) => ReactElement | null }) =>
    children(true),
}));
vi.mock('~/components/Sticker/ImageStickerOverlay', async (o) => ({
  ...(await o<object>()),
  ImageStickerOverlay: () => null,
}));
vi.mock('~/components/Cosmetics/EventDecoration/DrawnMediaHat', async (o) => ({
  ...(await o<object>()),
  DrawnMediaHat: () => null,
}));
vi.mock('~/components/ImageHash/ImageHash', async (o) => ({
  ...(await o<object>()),
  MediaHash: () => null,
}));
// Every flag off unless a test switches one on (reset after each).
const flags = vi.hoisted(() => ({ current: {} as Record<string, boolean> }));
vi.mock('~/providers/FeatureFlagsProvider', async (o) => ({
  ...(await o<object>()),
  useFeatureFlags: () => flags.current,
}));
afterEach(() => {
  flags.current = {};
});

import { ImageDetailCarousel } from '~/components/Image/DetailV2/ImageDetailCarousel';

const edge = (...segments: string[]) =>
  [env.NEXT_PUBLIC_IMAGE_LOCATION, ...segments].filter(Boolean).join('/');

const image = (overrides: { id: number; name: string | null; url: string }) => ({
  nsfwLevel: 1,
  height: 600,
  width: 400,
  type: 'image' as const,
  ...overrides,
});

const noop = () => undefined;

async function renderedImg(
  img: ReturnType<typeof image>,
  box: { width: number; height: number } = { width: 400, height: 300 }
) {
  await page.viewport(Math.max(1200, box.width + 200), Math.max(800, box.height + 200));
  renderWithProviders(
    <div style={{ width: box.width, height: box.height, display: 'flex' }}>
      <ImageDetailCarousel
        images={[img]}
        index={0}
        next={noop}
        previous={noop}
        canNavigate={false}
      />
    </div>
  );
  const element = await vi.waitFor(() => {
    const found = document.querySelector('img');
    if (!found) throw new Error('no <img> yet');
    return found;
  });
  return element;
}

async function renderedSrc(img: ReturnType<typeof image>) {
  const element = await renderedImg(img);
  // A `srcset` would let the browser pick a candidate the preload's `href` is not.
  expect(element.getAttribute('srcset')).toBeNull();
  return element.getAttribute('src');
}

describe('the carousel’s main <img> requests the URL the shell preloads', () => {
  test.each([
    [
      'a named image',
      image({ id: 4101, name: 'Sunset Over Hills.png', url: 'key-4101' }),
      edge('key-4101', 'original=true', 'Sunset Over Hills.jpeg'),
    ],
    [
      'an unnamed image (named by its id)',
      image({ id: 4102, name: null, url: 'key-4102' }),
      edge('key-4102', 'original=true', '4102.jpeg'),
    ],
  ])('%s', async (_, img, expected) => {
    const src = await renderedSrc(img);
    expect(src).toBe(expected);
    expect(src).toBe(imageDetailMainImageUrl(img));
  });
});

/** A real `width`×`height` PNG the test browser can load (it serves no edge URL). */
async function blobPng(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!)));
  return URL.createObjectURL(blob);
}

describe('imageDetailOptimizedMain on: the <img> requests the variant the shell preloads', () => {
  test('a 1024×1536 image: the 800 px variant, laid out 1024 px wide as the original was', async () => {
    flags.current = { imageDetailOptimizedMain: true };
    const img = {
      ...image({ id: 4105, name: 'Tall Portrait.png', url: 'key-4105' }),
      width: 1024,
      height: 1536,
    };
    // Wider and taller than the source, so neither `max-w-full` nor `max-h-full` caps it: the
    // width it lays out at is the `<img>`'s own.
    const element = await renderedImg(img, { width: 1400, height: 1800 });
    const url = edge('key-4105', 'width=800,optimized=true', 'Tall Portrait.jpeg');
    const escaped = edge('key-4105', 'width=800,optimized=true', 'Tall%20Portrait.jpeg');
    const src = element.getAttribute('src');
    const srcSet = element.getAttribute('srcset') ?? '';
    const sizes = element.getAttribute('sizes');

    // The layout, with the rendered descriptors: nothing serves the edge URL here, so the same
    // attributes are pointed at a real 800×1200 file, which is what the variant is. A density
    // srcset ("<url> 0.78125x") without a 1x entry gets `src` as an implicit 1x candidate, which a
    // 1x display picks: 800 px wide. The `w` candidate with `sizes` lays it out at 1024.
    const file = await blobPng(800, 1200);
    try {
      element.setAttribute('srcset', srcSet.replace(escaped, file));
      element.setAttribute('src', file);
      await vi.waitFor(() => {
        if (!element.complete || element.naturalWidth === 0) throw new Error('not loaded yet');
      });
      expect(element.currentSrc).toBe(file);
      expect(Math.round(element.getBoundingClientRect().width)).toBe(1024);
      expect(Math.round(element.getBoundingClientRect().height)).toBe(1536);
    } finally {
      URL.revokeObjectURL(file);
    }

    expect({ src, srcSet, sizes }).toEqual({
      src: url,
      srcSet: `${escaped} 800w`,
      sizes: '1024px',
    });
    expect(imageDetailMainImage(img, { optimized: true })).toEqual({
      url,
      srcSet: `${escaped} 800w`,
      sizes: '1024px',
    });
    // EdgeImage's `maxWidth: <width>` would beat `max-w-full` and clip the image.
    expect(element.style.maxWidth).toBe('');
  });

  test('a 400 px image keeps its original, with no srcset', async () => {
    flags.current = { imageDetailOptimizedMain: true };
    const img = image({ id: 4106, name: 'Small.png', url: 'key-4106' });
    expect(await renderedSrc(img)).toBe(edge('key-4106', 'original=true', 'Small.jpeg'));
  });
});

// The server-rendered page has no preload for its main image, so the `<img>` itself must ask for
// it at high priority; the mounted neighbour must not compete with it.
describe('fetch priority of the carousel’s slides', () => {
  test('the slide in view is fetched eagerly at high priority, its neighbour is not', async () => {
    await page.viewport(1200, 800);
    renderWithProviders(
      <div style={{ width: 400, height: 300, display: 'flex' }}>
        <ImageDetailCarousel
          images={[
            image({ id: 4105, name: 'main.png', url: 'key-4105' }),
            image({ id: 4106, name: 'next.png', url: 'key-4106' }),
          ]}
          index={0}
          next={noop}
          previous={noop}
          canNavigate
          loop={false}
        />
      </div>
    );
    const imgAt = (src: string) => document.querySelector(`img[src="${src}"]`);
    const [main, neighbour] = await vi.waitFor(() => {
      const a = imgAt(edge('key-4105', 'original=true', 'main.jpeg'));
      const b = imgAt(edge('key-4106', 'original=true', 'next.jpeg'));
      if (!a || !b) throw new Error('both slides not drawn yet');
      return [a, b];
    });
    expect(main.getAttribute('fetchpriority')).toBe('high');
    expect(main.getAttribute('loading')).toBe('eager');
    expect(neighbour.getAttribute('fetchpriority')).toBeNull();
    expect(neighbour.getAttribute('loading')).not.toBe('eager');
  });
});

// A null `url` (a block, to its owner) must not reach `EdgeMedia`, which draws a broken image.
describe('a slide whose media the server withheld', () => {
  test.each(['image', 'video'] as const)('a %s with no url shows WithheldMedia', async (type) => {
    await page.viewport(1200, 800);
    renderWithProviders(
      <div data-slide style={{ width: 400, height: 300, display: 'flex' }}>
        <ImageDetailCarousel
          images={[
            { id: 4103, name: 'mine.png', nsfwLevel: 1, height: 600, width: 400, type, url: null },
          ]}
          index={0}
          next={noop}
          previous={noop}
          canNavigate={false}
        />
      </div>
    );
    const slide = await vi.waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-slide]');
      if (!found?.querySelector('img, video, svg')) throw new Error('slide not drawn yet');
      return found;
    });
    expect(slide.textContent).toContain('Media unavailable');
    expect(slide.querySelector('img, video')).toBeNull();
  });
});

describe("an owner's blocked slide that image.get sends to the owner route", () => {
  // The route does not exist on the test server, so the media ends on RetractedMedia's error text;
  // every src a media element is given is read from the record, not the DOM.
  test.each(['image', 'video'] as const)(
    'a %s loads from the owner route and asks the CDN for nothing',
    async (type) => {
      await page.viewport(1200, 800);
      const srcs: string[] = [];
      const observer = new MutationObserver((records) => {
        for (const r of records) {
          const nodes = r.type === 'attributes' ? [r.target] : [...r.addedNodes];
          for (const node of nodes) {
            if (!(node instanceof Element)) continue;
            for (const el of [node, ...node.querySelectorAll('[src]')])
              if (el.hasAttribute('src')) srcs.push(el.getAttribute('src') ?? '');
          }
        }
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['src'],
      });
      try {
        renderWithProviders(
          <div data-slide style={{ width: 400, height: 300, display: 'flex' }}>
            <ImageDetailCarousel
              images={[
                {
                  id: 4104,
                  name: 'mine.png',
                  nsfwLevel: 1,
                  height: 600,
                  width: 400,
                  type,
                  url: null,
                  ingestion: 'Blocked',
                  ownerRetractedMedia: true,
                },
              ]}
              index={0}
              next={noop}
              previous={noop}
              canNavigate={false}
            />
          </div>
        );
        await expect.element(page.getByText('Not viewable here')).toBeVisible();
      } finally {
        observer.disconnect();
      }
      expect([...new Set(srcs)]).toEqual(['/api/retracted-media/own/4104']);
    }
  );
});
