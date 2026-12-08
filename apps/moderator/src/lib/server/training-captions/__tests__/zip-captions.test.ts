import { describe, expect, it } from 'vitest';
import { CAPTION_LIMITS } from '$lib/training-captions';
import { readZipCaptions } from '../zip-captions';
import {
  datasetZip,
  fakeImage,
  IMAGE_MARKER,
  imageMarkerOffsets,
  rangeServer,
} from './zip-range-fixture';

const URL = 'https://storage.example/dataset.zip';

describe('readZipCaptions: text only', () => {
  it('returns the captions and never requests a byte of a dataset image', async () => {
    const zip = await datasetZip({
      'img/001.png': fakeImage(),
      'img/001.txt': 'a cat, sitting',
      'img/002.png': fakeImage(),
      'img/002.txt': 'a dog',
    });
    const markers = imageMarkerOffsets(zip);
    expect(markers.length).toBeGreaterThan(100);
    const server = rangeServer(zip);

    const out = await readZipCaptions(server.fetchFn, URL);

    expect(out).toEqual({
      status: 'ok',
      captionFiles: 2,
      truncated: false,
      captions: [
        { file: 'img/001.txt', text: 'a cat, sitting', cut: false },
        { file: 'img/002.txt', text: 'a dog', cut: false },
      ],
    });
    const touched = markers.filter((at) => server.served.some(([s, e]) => at <= e && at >= s));
    expect(touched).toEqual([]);
    expect(JSON.stringify(out)).not.toContain(IMAGE_MARKER);
  });

  it('reads deflated captions', async () => {
    const zip = await datasetZip({ 'a.png': fakeImage(), 'a.txt': 'deflated caption' }, 'DEFLATE');
    const out = await readZipCaptions(rangeServer(zip).fetchFn, URL);
    expect(out.status === 'ok' && out.captions).toEqual([
      { file: 'a.txt', text: 'deflated caption', cut: false },
    ]);
  });

  it('passes on no binary content behind a .txt name', async () => {
    const zip = await datasetZip({ 'x.txt': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]) });
    const out = await readZipCaptions(rangeServer(zip).fetchFn, URL);
    expect(out.status === 'ok' && out.captions).toEqual([
      { file: 'x.txt', text: null, cut: false },
    ]);
  });

  it('is unavailable, and cancels the body, when storage ignores the range request', async () => {
    const zip = await datasetZip({ 'a.png': fakeImage(), 'a.txt': 'caption' });
    const server = rangeServer(zip, { ranges: false });
    const out = await readZipCaptions(server.fetchFn, URL);
    expect(out.status).toBe('unavailable');
    expect(server.state).toEqual({ wholeFile: 1, cancelled: 1 });
  });
});

describe('readZipCaptions: caps', () => {
  it(`returns at most ${CAPTION_LIMITS.files} caption files and says it was cut`, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i <= CAPTION_LIMITS.files; i++)
      files[`${String(i).padStart(5, '0')}.txt`] = `t${i}`;
    const out = await readZipCaptions(rangeServer(await datasetZip(files)).fetchFn, URL);
    expect(out.status === 'ok' && [out.captions.length, out.captionFiles, out.truncated]).toEqual([
      CAPTION_LIMITS.files,
      CAPTION_LIMITS.files + 1,
      true,
    ]);
  });

  it(`cuts a caption to ${CAPTION_LIMITS.captionBytes} bytes`, async () => {
    // Multi-byte, so a cap counted in characters instead of bytes would let through about twice as much.
    const long = 'cät, '.repeat(1000);
    for (const compression of ['STORE', 'DEFLATE'] as const) {
      const zip = await datasetZip({ 'long.txt': long }, compression);
      const out = await readZipCaptions(rangeServer(zip).fetchFn, URL);
      const c = out.status === 'ok' ? out.captions[0] : null;
      expect(c?.cut).toBe(true);
      expect(Buffer.byteLength(c?.text ?? '')).toBeLessThanOrEqual(CAPTION_LIMITS.captionBytes);
      expect(Buffer.byteLength(c?.text ?? '')).toBeGreaterThan(CAPTION_LIMITS.captionBytes - 10);
    }
  });

  it(`stops at ${CAPTION_LIMITS.totalBytes} bytes of caption text in one response`, async () => {
    const files: Record<string, string> = {};
    const each = 'x'.repeat(2000);
    for (let i = 0; i < 1100; i++) files[`${String(i).padStart(4, '0')}.txt`] = each;
    const out = await readZipCaptions(rangeServer(await datasetZip(files)).fetchFn, URL);
    if (out.status !== 'ok') throw new Error(out.status);
    const total = out.captions.reduce((n, c) => n + Buffer.byteLength(c.text ?? ''), 0);
    expect(out.truncated).toBe(true);
    expect(total).toBeLessThanOrEqual(CAPTION_LIMITS.totalBytes);
    expect(out.captions.length).toBe(Math.floor(CAPTION_LIMITS.totalBytes / 2000));
  });
});
