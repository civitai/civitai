import { describe, expect, it } from 'vitest';
import { modelCarouselPreloadRequest } from '~/components/Model/ModelCarousel/model-carousel-main-media';
import type { ModelCarouselImage } from '~/components/Model/ModelCarousel/model-carousel-main-media';
import {
  carouselImage,
  firstSlideSrc,
} from '~/components/Model/ModelCarousel/__tests__/model-carousel-main-image.fixtures';
import { env } from '~/env/client';

/**
 * `modelCarouselPreloadRequest` and the viewer's blur levels: an NSFW first slide is preloaded only
 * when the viewer's `ImageGuard2` renders it unblurred. Blur levels are literal bit sets (R 4, X 8,
 * XXX 16, Blocked 32); the URL is the fixture's literal, which the real carousel's `<img>` is pinned
 * to in `ModelCarousel.mainImageUrl.browser.test.tsx`.
 */

const LOCATION = env.NEXT_PUBLIC_IMAGE_LOCATION;
const slide = (nsfwLevel: number) =>
  carouselImage(4101, { nsfwLevel }) as unknown as ModelCarouselImage;
const preload = (nsfwLevel: number, blurLevels: number | undefined) =>
  modelCarouselPreloadRequest({
    image: slide(nsfwLevel),
    hiDpi: false,
    retractedMediaViewer: null,
    blurLevels,
  });
const SENT = { outcome: 'sent', request: { url: firstSlideSrc(LOCATION), srcSet: undefined } };

describe('modelCarouselPreloadRequest: an NSFW first slide', () => {
  it('R, viewer blurs only X and above (blur off, browsing PG–R): sent, the slide’s URL', () => {
    expect(preload(4, 8 | 16 | 32)).toEqual(SENT);
  });

  it('X, viewer blurs only Blocked (blur off, browsing PG–XXX): sent', () => {
    expect(preload(8, 32)).toEqual(SENT);
  });

  it('R, viewer blurs every mature level (blur on): nsfw', () => {
    expect(preload(4, 4 | 8 | 16 | 32)).toEqual({ outcome: 'nsfw' });
  });

  it('X, viewer browses PG–R only: nsfw (X is in their blur set)', () => {
    expect(preload(8, 8 | 16 | 32)).toEqual({ outcome: 'nsfw' });
  });

  it('blur levels unknown: nsfw, at R and at XXX', () => {
    expect(preload(4, undefined)).toEqual({ outcome: 'nsfw' });
    expect(preload(16, undefined)).toEqual({ outcome: 'nsfw' });
  });

  it('unrated (0) is withheld whatever the blur levels: only a moderator or owner sees it', () => {
    expect(preload(0, 0)).toEqual({ outcome: 'nsfw' });
    expect(preload(0, 32)).toEqual({ outcome: 'nsfw' });
  });

  it('control: a PG slide is sent with the blur levels unknown or all set', () => {
    expect(preload(1, undefined)).toEqual(SENT);
    expect(preload(1, 4 | 8 | 16 | 32)).toEqual(SENT);
  });
});
