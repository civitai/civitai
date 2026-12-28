import { describe, expect, it } from 'vitest';
import { isWideShowcaseImage } from './showcase-grid.utils';

describe('isWideShowcaseImage', () => {
  it('spans landscape images, which a portrait card crops to under half their width', () => {
    expect(isWideShowcaseImage({ width: 1920, height: 1080 })).toBe(true);
    expect(isWideShowcaseImage({ width: 1216, height: 832 })).toBe(true);
    expect(isWideShowcaseImage({ width: 1024, height: 768 })).toBe(true);
  });

  it('keeps square and portrait images in one column', () => {
    expect(isWideShowcaseImage({ width: 1024, height: 1024 })).toBe(false);
    expect(isWideShowcaseImage({ width: 1080, height: 1000 })).toBe(false);
    expect(isWideShowcaseImage({ width: 832, height: 1216 })).toBe(false);
  });

  it('keeps an image without a height in one column', () => {
    expect(isWideShowcaseImage({ width: 1024, height: null })).toBe(false);
    expect(isWideShowcaseImage({ width: 1024, height: 0 })).toBe(false);
  });
});
