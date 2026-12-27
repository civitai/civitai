import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as S3Utils from '~/utils/s3-utils';

const h = vi.hoisted(() => ({ stored: [] as Buffer[] }));

// The store is the network; the fetch is stubbed below; the transform, sniff and measuring are real.
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  uploadImageBufferToStore: vi.fn(async (bytes: Buffer) => {
    h.stored.push(bytes);
    return { key: '00000000-0000-4000-8000-000000000000', backend: 'backblaze' };
  }),
}));

import { stageGenerationOutputImage } from '~/server/services/blocks/block-image-upload.service';

const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#336699' } })
    .png()
    .toBuffer();

beforeEach(async () => {
  h.stored = [];
  const bytes = await png(400, 200);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array(bytes), { status: 200 }))
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('stageGenerationOutputImage transform', () => {
  it('stores the transformed bytes and measures them, not the orchestrator dimensions', async () => {
    const staged = await stageGenerationOutputImage({
      imageUrl: 'https://orchestration.civitai.com/blob/1',
      width: 400,
      height: 200,
      source: 'test',
      transform: (bytes) =>
        sharp(bytes).extract({ left: 0, top: 50, width: 400, height: 100 }).toBuffer(),
    });
    const stored = await sharp(h.stored[0]).metadata();
    expect({ width: stored.width, height: stored.height }).toEqual({ width: 400, height: 100 });
    expect({ width: staged.width, height: staged.height }).toEqual({ width: 400, height: 100 });
  });

  it('refuses a transform that returns something other than an image', async () => {
    await expect(
      stageGenerationOutputImage({
        imageUrl: 'https://orchestration.civitai.com/blob/1',
        width: null,
        height: null,
        source: 'test',
        transform: async () => Buffer.from('not an image'),
      })
    ).rejects.toThrow('not a supported image');
    expect(h.stored).toHaveLength(0);
  });
});

describe('stageGenerationOutputImage signal', () => {
  it('passes the signal to the fetch and stores nothing once aborted', async () => {
    const controller = new AbortController();
    let fetchSignal: AbortSignal | null | undefined;
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      fetchSignal = init?.signal;
      controller.abort();
      return new Response(new Uint8Array(await png(10, 10)), { status: 200 });
    });
    await expect(
      stageGenerationOutputImage({
        imageUrl: 'https://orchestration.civitai.com/blob/1',
        width: 10,
        height: 10,
        source: 'test',
        signal: controller.signal,
      })
    ).rejects.toThrow();
    expect(fetchSignal?.aborted).toBe(true);
    expect(h.stored).toHaveLength(0);
  });
});

// An ID3v2 tag with a 4-byte body, then an MPEG-1 Layer III frame header.
const mp3 = Buffer.from([
  0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64,
]);

describe('stageGenerationOutputImage audio', () => {
  const stage = (bytes: Buffer, mode: { audio?: boolean } = { audio: true }) => {
    vi.mocked(fetch).mockImplementation(
      async () => new Response(new Uint8Array(bytes), { status: 200 })
    );
    return stageGenerationOutputImage({
      imageUrl: 'https://orchestration-new.civitai.com/v2/consumer/blobs/X.mp3',
      width: null,
      height: null,
      source: 'test',
      ...mode,
    });
  };

  it('stores an MP3 as audio/mpeg with its size and no dimensions', async () => {
    const staged = await stage(mp3);
    expect(staged).toEqual({
      url: '00000000-0000-4000-8000-000000000000',
      mimeType: 'audio/mpeg',
      hash: undefined,
      width: undefined,
      height: undefined,
      metadata: { size: mp3.byteLength },
    });
    expect(h.stored[0]).toEqual(mp3);
  });

  it('measures the length of an MP3 made of whole frames', async () => {
    // One whole MPEG-1 Layer III frame at 128 kbps and 44.1 kHz: 1152 samples in 417 bytes.
    const frame = Buffer.alloc(417);
    frame.set([0xff, 0xfb, 0x90, 0x00]);
    const staged = await stage(Buffer.concat([frame, frame]));
    expect(staged.metadata).toEqual({ size: 834, duration: (2 * 1152) / 44_100 });
  });

  it('refuses bytes that are not an MP3, and stores nothing', async () => {
    await expect(stage(await png(10, 10))).rejects.toThrow('not a supported audio');
    expect(h.stored).toHaveLength(0);
  });

  it('still refuses an MP3 where an image is expected', async () => {
    await expect(stage(mp3, {})).rejects.toThrow('not a supported image');
    expect(h.stored).toHaveLength(0);
  });
});
