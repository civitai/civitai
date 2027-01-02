import { describe, expect, it } from 'vitest';
import {
  imageDetailMainImage,
  imageDetailMainImageUrl,
  imageDetailMediaProps,
  imageDetailPreloadUrl,
  imageDetailVariantWidth,
} from '~/components/Image/DetailV2/image-detail-main-media';
import { env } from '~/env/client';
import { NsfwLevel } from '~/server/common/enums';

/**
 * `imageDetailMainImageUrl` names the `<img>` request only; media the carousel does not render as
 * an `<img>` has none. (That the rendered `<img>` asks for exactly this URL is
 * `ImageDetailCarousel.mainImageUrl.browser.test.tsx`; which viewers get it, the endpoint suite.)
 */

const edge = (...segments: string[]) =>
  [env.NEXT_PUBLIC_IMAGE_LOCATION, ...segments].filter(Boolean).join('/');

const base = { id: 5150, name: 'Field at Dawn.webp', url: 'key-5150' };

describe('imageDetailMainImageUrl', () => {
  it('an image: its original, under its name with the delivered extension', () => {
    expect(imageDetailMainImageUrl({ ...base, type: 'image' })).toBe(
      edge('key-5150', 'original=true', 'Field at Dawn.jpeg')
    );
  });

  it.each([
    ['a video', { ...base, type: 'video' as const }],
    ['audio', { ...base, type: 'audio' as const }],
    ['no URL (media the viewer is not sent)', { ...base, url: null, type: 'image' as const }],
  ])('none for %s', (_, image) => {
    expect(imageDetailMainImageUrl(image)).toBeUndefined();
  });
});

describe('imageDetailVariantWidth', () => {
  // The ladder is [96, 320, 450, 512, 800, 1200, 1600, 2200]; the edge cap is 1800.
  it.each([
    [4000, 1600],
    [2200, 1600],
    [1800, 1600],
    [1700, 1600],
    [1600, 1600],
    [1536, 1200],
    [1216, 1200],
    [1200, 1200],
    [1024, 800],
    [832, 800],
    [512, 512],
    [500, 450],
    [450, 450],
  ])('a %i px source: %i', (sourceWidth, expected) => {
    expect(imageDetailVariantWidth(sourceWidth)).toBe(expected);
  });

  it.each([[449], [300], [0], [null], [undefined]])(
    'a %s px source keeps its original',
    (sourceWidth) => {
      expect(imageDetailVariantWidth(sourceWidth)).toBeUndefined();
    }
  );
});

describe('imageDetailMediaProps', () => {
  const image = { ...base, type: 'image' as const, width: 1024, height: 1536 };
  const ORIGINAL_PROPS = {
    src: 'key-5150',
    name: 'Field at Dawn.webp',
    type: 'image',
    anim: true,
    original: undefined,
  };

  it.each([
    ['no options', undefined],
    ['the flag off', { optimized: false }],
  ])('%s: the original’s props, nothing else', (_, options) => {
    expect(imageDetailMediaProps(image, options)).toStrictEqual(ORIGINAL_PROPS);
  });

  it('the flag on: the variant width, its 800w srcSet, sizes at the source width, no maxWidth', () => {
    expect(imageDetailMediaProps(image, { optimized: true })).toStrictEqual({
      ...ORIGINAL_PROPS,
      width: 800,
      style: { maxWidth: undefined },
      imageProps: {
        srcSet: `${edge('key-5150', 'width=800,optimized=true', 'Field%20at%20Dawn.jpeg')} 800w`,
        sizes: '1024px',
      },
    });
  });

  it.each([
    ['a video', { ...image, type: 'video' as const }],
    ['a GIF', { ...image, mimeType: 'image/gif' }],
    ['no width', { ...image, width: null }],
    ['no height', { ...image, height: null }],
    ['a source narrower than the smallest variant', { ...image, width: 400, height: 600 }],
    // The edge forwards these untouched: the "variant" would be the original file, mislabelled.
    ['a URL the edge passes through', { ...image, url: 'https://elsewhere.test/a.png' }],
  ])('the flag on, %s: unchanged', (_, input) => {
    expect(imageDetailMediaProps(input, { optimized: true })).toStrictEqual(
      imageDetailMediaProps(input)
    );
  });
});

describe('imageDetailMainImage with the flag on', () => {
  it('a 1024 px image: the 800 px optimized variant, laid out at 1024 px', () => {
    expect(
      imageDetailMainImage(
        { ...base, type: 'image', width: 1024, height: 1536 },
        { optimized: true }
      )
    ).toEqual({
      url: edge('key-5150', 'width=800,optimized=true', 'Field at Dawn.jpeg'),
      srcSet: `${edge('key-5150', 'width=800,optimized=true', 'Field%20at%20Dawn.jpeg')} 800w`,
      sizes: '1024px',
    });
  });

  it('a 4000 px image: the 1600 px rung, never the 1800 cap (the cacher would serve 2200)', () => {
    expect(
      imageDetailMainImage(
        { ...base, type: 'image', width: 4000, height: 3000 },
        { optimized: true }
      )
    ).toEqual({
      url: edge('key-5150', 'width=1600,optimized=true', 'Field at Dawn.jpeg'),
      srcSet: `${edge('key-5150', 'width=1600,optimized=true', 'Field%20at%20Dawn.jpeg')} 1600w`,
      sizes: '4000px',
    });
  });

  it('a 400 px image: its original, with no srcSet', () => {
    expect(
      imageDetailMainImage({ ...base, type: 'image', width: 400, height: 600 }, { optimized: true })
    ).toEqual({ url: edge('key-5150', 'original=true', 'Field at Dawn.jpeg') });
  });

  it('the flag off: the original, with no srcSet, whatever the size', () => {
    expect(imageDetailMainImage({ ...base, type: 'image', width: 4000, height: 3000 }, {})).toEqual(
      { url: edge('key-5150', 'original=true', 'Field at Dawn.jpeg') }
    );
  });
});

describe('imageDetailPreloadUrl', () => {
  const image = (nsfwLevel: number) => ({
    ...base,
    type: 'image' as const,
    nsfwLevel,
    poi: false,
    user: { id: 1 },
  });
  const viewer = { id: 2 };

  it('a PG image for a signed-in viewer', () => {
    expect(
      imageDetailPreloadUrl({ image: image(NsfwLevel.PG), viewer, canViewNsfw: false })
    ).toEqual({ url: edge('key-5150', 'original=true', 'Field at Dawn.jpeg') });
  });

  it('a PG image for a signed-in viewer, the flag on: the variant, its srcSet and sizes', () => {
    expect(
      imageDetailPreloadUrl({
        image: { ...image(NsfwLevel.PG), width: 1024, height: 1536 },
        viewer,
        canViewNsfw: false,
        optimized: true,
      })
    ).toEqual({
      url: edge('key-5150', 'width=800,optimized=true', 'Field at Dawn.jpeg'),
      srcSet: `${edge('key-5150', 'width=800,optimized=true', 'Field%20at%20Dawn.jpeg')} 800w`,
      sizes: '1024px',
    });
  });

  it.each([
    ['no image', { image: null, viewer, canViewNsfw: false }],
    [
      'an unrated image (the guard blurs per viewer)',
      { image: image(0), viewer, canViewNsfw: true },
    ],
    ['an X image on .red', { image: image(NsfwLevel.X), viewer, canViewNsfw: true }],
    [
      'a PG image a contest forces to X, on .com',
      { image: image(NsfwLevel.PG), viewer, canViewNsfw: false, forcedBrowsingLevel: NsfwLevel.X },
    ],
  ])('none for %s', (_, input) => {
    expect(imageDetailPreloadUrl(input)).toBeUndefined();
  });
});
