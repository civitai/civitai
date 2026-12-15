import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import {
  flattenTransparentImage,
  visionImageUrl,
} from '~/server/services/blocks/app-impersonation.media';

/**
 * Listing media handed to the impersonation model: an image with transparency is flattened onto
 * a background that contrasts with its art before the model reads it.
 */

const SIZE = 40;

/**
 * A square of `rgb` art (alpha 255) in the middle of a transparent (alpha 0) canvas. The
 * transparent pixels carry `hidden` as their RGB (the art's own colour unless given), so a rule
 * that reads them would see a different picture.
 */
async function artOnTransparent(
  rgb: [number, number, number],
  format: 'png' | 'webp' = 'png',
  hidden: [number, number, number] = rgb
) {
  const raw = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const inArt = x >= 10 && x < 30 && y >= 10 && y < 30;
      const i = (y * SIZE + x) * 4;
      const c = inArt ? rgb : hidden;
      raw[i] = c[0];
      raw[i + 1] = c[1];
      raw[i + 2] = c[2];
      raw[i + 3] = inArt ? 255 : 0;
    }
  const img = sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 4 } });
  return format === 'png' ? img.png().toBuffer() : img.webp({ lossless: true }).toBuffer();
}

/** The [r, g, b, a] at (x, y) of a data URL's image. */
async function pixel(dataUrl: string, x: number, y: number) {
  const bytes = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
  const { data, info } = await sharp(bytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [data[i], data[i + 1], data[i + 2], data[i + 3]];
}

describe('flattenTransparentImage', () => {
  it('🔴 dark art on transparency goes on WHITE, and the art stays dark', async () => {
    const flat = await flattenTransparentImage(await artOnTransparent([10, 20, 30], 'webp'));
    expect(flat?.background).toBe('white');
    expect(flat?.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(await pixel(flat!.dataUrl, 2, 2)).toEqual([255, 255, 255, 255]);
    expect(await pixel(flat!.dataUrl, 20, 20)).toEqual([10, 20, 30, 255]);
  });

  it('light art on transparency goes on BLACK, and the art stays light', async () => {
    const flat = await flattenTransparentImage(await artOnTransparent([240, 230, 220]));
    expect(flat?.background).toBe('black');
    expect(await pixel(flat!.dataUrl, 2, 2)).toEqual([0, 0, 0, 255]);
    expect(await pixel(flat!.dataUrl, 20, 20)).toEqual([240, 230, 220, 255]);
  });

  it('the light/dark split is the luminance threshold, not the red channel alone', async () => {
    // Pure red: luma 76, so dark art; pure green: luma 150, so light art.
    expect((await flattenTransparentImage(await artOnTransparent([255, 0, 0])))?.background).toBe(
      'white'
    );
    expect((await flattenTransparentImage(await artOnTransparent([0, 255, 0])))?.background).toBe(
      'black'
    );
  });

  it('🔴 fully transparent pixels do not count, whatever RGB they carry', async () => {
    // Light art; the transparent 75% of the canvas stores RGB 0. Averaging every pixel would
    // read the art as dark (mean 60) and put light art on white.
    const flat = await flattenTransparentImage(
      await artOnTransparent([240, 240, 240], 'png', [0, 0, 0])
    );
    expect(flat?.background).toBe('black');
  });

  it('🔴 partly transparent pixels count by how visible they are', async () => {
    // 300 near-invisible dark pixels (alpha 10) and 100 solid light ones (alpha 255): weighted by
    // alpha the art is light (luma 228); counting each visible pixel once it is dark (luma 64).
    const raw = Buffer.alloc(20 * 20 * 4);
    for (let p = 0; p < 400; p++) {
      const light = p < 100;
      raw.fill(light ? 255 : 0, p * 4, p * 4 + 3);
      raw[p * 4 + 3] = light ? 255 : 10;
    }
    const bytes = await sharp(raw, { raw: { width: 20, height: 20, channels: 4 } })
      .png()
      .toBuffer();
    expect((await flattenTransparentImage(bytes))?.background).toBe('black');
  });

  it('a grayscale-with-alpha PNG (two channels) is read as such: dark art goes on white', async () => {
    const raw = Buffer.alloc(SIZE * SIZE * 2);
    for (let p = 0; p < SIZE * SIZE; p++) {
      raw[p * 2] = 0;
      raw[p * 2 + 1] = p % SIZE >= 10 && p % SIZE < 30 ? 255 : 0;
    }
    const bytes = await sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 2 } })
      .toColourspace('b-w')
      .png()
      .toBuffer();
    expect((await sharp(bytes).metadata()).channels).toBe(2);
    const flat = await flattenTransparentImage(bytes);
    expect(flat?.background).toBe('white');
    expect(await pixel(flat!.dataUrl, 2, 2)).toEqual([255, 255, 255, 255]);
    expect(await pixel(flat!.dataUrl, 20, 20)).toEqual([0, 0, 0, 255]);
  });

  it('an image over the pixel cap throws (and is then sent by its URL)', async () => {
    const huge = await sharp({
      create: {
        width: 4097,
        height: 4097,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .png()
      .toBuffer();
    await expect(flattenTransparentImage(huge)).rejects.toThrow();
  });

  it('an opaque image is not flattened, even when its format carries an alpha channel', async () => {
    const opaque = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    expect(await flattenTransparentImage(opaque)).toBeNull();
  });

  it('bytes that are not an image throw', async () => {
    await expect(flattenTransparentImage(Buffer.from('not an image'))).rejects.toThrow();
  });
});

describe('visionImageUrl', () => {
  const URL_ = 'https://img.example/icon.webp';

  it('🔴 a transparent image is sent as its flattened data URL, not its URL', async () => {
    const bytes = await artOnTransparent([0, 0, 0], 'webp');
    const fetchBytes = vi.fn(async () => bytes);
    const sent = await visionImageUrl(URL_, fetchBytes);
    expect(fetchBytes).toHaveBeenCalledWith(URL_);
    expect(sent.startsWith('data:image/png;base64,')).toBe(true);
    expect(await pixel(sent, 0, 0)).toEqual([255, 255, 255, 255]);
  });

  it('an opaque image is sent by its URL', async () => {
    const bytes = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 9, g: 9, b: 9 } },
    })
      .jpeg()
      .toBuffer();
    expect(await visionImageUrl(URL_, async () => bytes)).toBe(URL_);
  });

  it('a failed fetch or an undecodable body falls back to the URL', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(
      await visionImageUrl(URL_, async () => {
        throw new Error('HTTP 404');
      })
    ).toBe(URL_);
    expect(await visionImageUrl(URL_, async () => Buffer.from('<html>'))).toBe(URL_);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
