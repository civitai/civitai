import { crc32 } from 'zlib';
import sharp from 'sharp';

/**
 * REAL encoded fixtures for the animated-listing-image tests, shared so the suites that
 * exercise different ingest and attach paths build byte-identical inputs. sharp encodes the
 * WebP / GIF / PNG / JPEG ones; the APNG is assembled chunk-by-chunk from sharp-encoded
 * frames, since nothing in the dependency tree writes one (checked separately with ffprobe:
 * `apng, 2 frames`). Frames differ in colour so an encoder cannot collapse them.
 */

export const W = 96;
export const H = 54;

export function solid(shade: number) {
  return sharp({
    create: { width: W, height: H, channels: 3, background: { r: shade, g: 40, b: 90 } },
  });
}

/** `frames` vertically-stacked pages, the layout sharp encodes as an animation. */
export async function stackedFrames(frames: number) {
  const pages = await Promise.all(
    Array.from({ length: frames }, (_, i) =>
      solid(30 + i * 70)
        .raw()
        .toBuffer()
    )
  );
  return {
    raw: Buffer.concat(pages),
    opts: { width: W, height: H * frames, channels: 3 as const },
  };
}

export async function animatedWebp(frames = 3) {
  const { raw, opts } = await stackedFrames(frames);
  return sharp(raw, { raw: { ...opts, pageHeight: H } } as never)
    .webp({ loop: 0, delay: Array(frames).fill(100) })
    .toBuffer();
}

export async function animatedGif(frames = 3) {
  const { raw, opts } = await stackedFrames(frames);
  return sharp(raw, { raw: { ...opts, pageHeight: H } } as never)
    .gif({ loop: 0 })
    .toBuffer();
}

export function pngChunks(png: Buffer) {
  const out: { type: string; data: Buffer }[] = [];
  let o = 8;
  while (o < png.length) {
    const len = png.readUInt32BE(o);
    out.push({
      type: png.toString('latin1', o + 4, o + 8),
      data: png.subarray(o + 8, o + 8 + len),
    });
    o += 12 + len;
  }
  return out;
}

export function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function fcTL(sequence: number) {
  const b = Buffer.alloc(26);
  b.writeUInt32BE(sequence, 0);
  b.writeUInt32BE(W, 4);
  b.writeUInt32BE(H, 8);
  b.writeUInt16BE(1, 20); // delay 1/10 s
  b.writeUInt16BE(10, 22);
  return b;
}

/**
 * A spec-shaped APNG: IHDR, acTL(num_frames), then per frame an fcTL followed by the
 * frame's image data (IDAT for the default image, fdAT after it). `declaredFrames`
 * lets a case declare a single-frame animation, which renders as a still.
 */
export async function apng(frameShades: number[], declaredFrames = frameShades.length) {
  const encoded = await Promise.all(frameShades.map((s) => solid(s).png().toBuffer()));
  const ihdr = pngChunks(encoded[0]).find((c) => c.type === 'IHDR')!.data;
  const idat = (png: Buffer) =>
    Buffer.concat(
      pngChunks(png)
        .filter((c) => c.type === 'IDAT')
        .map((c) => c.data)
    );
  const acTL = Buffer.alloc(8);
  acTL.writeUInt32BE(declaredFrames, 0);
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('acTL', acTL),
  ];
  let seq = 0;
  encoded.forEach((png, i) => {
    parts.push(chunk('fcTL', fcTL(seq++)));
    if (i === 0) parts.push(chunk('IDAT', idat(png)));
    else {
      const s = Buffer.alloc(4);
      s.writeUInt32BE(seq++);
      parts.push(chunk('fdAT', Buffer.concat([s, idat(png)])));
    }
  });
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

export const STILLS = {
  png: () => solid(10).png().toBuffer(),
  jpeg: () => solid(10).jpeg().toBuffer(),
  webp: () => solid(10).webp().toBuffer(),
  // An APNG container whose acTL declares ONE frame renders as a still.
  'single-frame apng': () => apng([10], 1),
};

export const ANIMATED = {
  'animated webp': () => animatedWebp(),
  // Two frames: the lowest count that is animation, so a `> 2` style bound is caught.
  'two-frame webp': () => animatedWebp(2),
  apng: () => apng([10, 200]),
};
