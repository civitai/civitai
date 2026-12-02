import { describe, expect, it } from 'vitest';
import { getEdgeUrl, getVideoUrls } from '../edge-url';

const VIDEO = 'b9eb4fcf-a45a-4960-b6de-1c7b412d824a';

describe('getVideoUrls poster', () => {
  it('asks the CDN for a transcoded still frame of the video', () => {
    const { poster } = getVideoUrls(VIDEO, { width: 450 });
    expect(poster).toContain('anim=false');
    expect(poster).toContain('transcode=true');
    expect(poster).toContain('width=450');
  });

  it('uses a given thumbnail image as is', () => {
    const { poster } = getVideoUrls(VIDEO, { width: 450 }, 'thumb-image-uuid');
    expect(poster).toContain('thumb-image-uuid');
    expect(poster).not.toContain('transcode=true');
  });
});

describe('getEdgeUrl cacheBust', () => {
  it('leaves the url as it was without one', () => {
    const url = getEdgeUrl('image-key', { width: 450, name: 'a.jpeg' });
    expect(url.endsWith('image-key/width=450/a.jpeg')).toBe(true);
    expect(url).not.toContain('?');
  });

  it('adds it as a query, so the CDN reads a fresh copy and the path stays the same', () => {
    const plain = getEdgeUrl('image-key', { width: 450, name: 'a.jpeg' });
    expect(getEdgeUrl('image-key', { width: 450, name: 'a.jpeg', cacheBust: 17 })).toBe(
      `${plain}?v=17`
    );
  });

  it('reaches the video and its poster', () => {
    const { mp4, poster } = getVideoUrls(VIDEO, { width: 450, cacheBust: 17 });
    expect(mp4).toMatch(/\?v=17$/);
    expect(poster).toMatch(/\?v=17$/);
  });
});
