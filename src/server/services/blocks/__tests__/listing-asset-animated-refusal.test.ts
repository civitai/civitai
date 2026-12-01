import { createHash } from 'crypto';
import { crc32 } from 'zlib';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as LoggingClient from '~/server/logging/client';
import type * as S3Utils from '~/utils/s3-utils';
import type * as SafeFetch from '~/server/utils/safe-fetch';

/**
 * Listing media is shown as a still everywhere, so an animated image must not become
 * one — and the refusal has to hold on the SERVER, against the stored bytes, because
 * the browser's animated-WebP check is skipped for moderators, never runs for the CLI,
 * and an APNG passes every format check as a plain PNG.
 *
 * Every fixture is a REAL encoded image (sharp for WebP / GIF / PNG / JPEG; an APNG
 * assembled chunk-by-chunk from sharp-encoded frames, since nothing in the dependency
 * tree writes one). Each ingest path is driven through its real proc with only the
 * store, the fetch and `createImage` replaced, so the decode and the frame count run
 * for real.
 *
 * Paths covered: the listing upload persist (`persistListingAssetImage`), the OG-image
 * URL import (`ingestListingAssetFromUrl`), and the seam where a BLOCK upload — which
 * keeps animated bytes — is later attached as a listing cover.
 */

const { mockDb, mockCreateImage, mockS3Send, mockSafeFetch, mockUploadToStore } = vi.hoisted(() => {
  const db = {
    appListing: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      update: vi.fn(async (..._a: unknown[]) => ({})),
    },
    image: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    $queryRaw: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    $transaction: vi.fn(async (arg: unknown) => {
      if (typeof arg === 'function') return (arg as (tx: unknown) => unknown)(db);
      return Promise.all(arg as Promise<unknown>[]);
    }),
  };
  return {
    mockDb: db,
    mockCreateImage: vi.fn(async (..._a: unknown[]) => ({ id: 777 })),
    mockS3Send: vi.fn(),
    mockSafeFetch: vi.fn(),
    mockUploadToStore: vi.fn(async (..._a: unknown[]) => ({ key: 'imported-key' })),
  };
});

vi.mock('~/server/db/client', () => ({ dbRead: mockDb, dbWrite: mockDb }));
vi.mock('~/server/logging/client', async (importOriginal) => ({
  ...(await importOriginal<typeof LoggingClient>()),
  logToAxiom: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/image.service', () => ({ createImage: mockCreateImage }));
vi.mock('~/client-utils/edge-url', () => ({ getEdgeUrl: (u: string) => `edge:${u}` }));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getImageUploadBackend: async () => ({
    s3: { send: mockS3Send },
    bucket: 'test-image-bucket',
    backend: 'backblaze' as const,
  }),
  uploadImageBufferToStore: mockUploadToStore,
}));
vi.mock('~/server/utils/safe-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof SafeFetch>()),
  safeFetch: mockSafeFetch,
}));

import { setListingCover } from '../app-listing-assets.service';
import { persistBlockUploadImage } from '../block-image-upload.service';
import { ingestListingAssetFromUrl } from '../listing-meta.service';
import { persistListingAssetImage } from '../offsite-listing.service';
import { apngFrameCount, isAnimatedRaster } from '~/server/utils/image-animation';
import { withStoredObjectReading, type StoredObjectReading } from '../stored-object-integrity';
import { stripBlockProvenanceMetadata } from '~/shared/utils/block-provenance-metadata';

/** Pinned literally, not imported: the wording is the contract under test. */
const ANIMATED_REFUSAL =
  "animated images can't be used as listing media — upload a still PNG, JPEG or WebP";

// ---------------------------------------------------------------------------
// A minimal object store the real probe + head talk to.
// ---------------------------------------------------------------------------

const store = new Map<string, Buffer>();
const etagOf = (bytes: Buffer) => `"${createHash('md5').update(bytes).digest('hex')}"`;

/** Set when every store request should fail as infrastructure (a 5xx), not as a miss. */
let storeOutage: Error | null = null;

mockS3Send.mockImplementation(async (command: unknown) => {
  if (storeOutage) throw storeOutage;
  const key = (command as { input: { Key: string } }).input.Key;
  const bytes = store.get(key);
  if (!bytes) {
    throw Object.assign(new Error('NoSuchKey'), {
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });
  }
  if (command instanceof HeadObjectCommand) return { ETag: etagOf(bytes) };
  if (command instanceof GetObjectCommand) {
    return {
      Body: { transformToByteArray: async () => new Uint8Array(bytes) },
      ContentRange: `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
      ETag: etagOf(bytes),
    };
  }
  throw new Error('unexpected S3 command');
});

// ---------------------------------------------------------------------------
// Real fixtures. Frames differ in colour so an encoder cannot collapse them.
// ---------------------------------------------------------------------------

const W = 96;
const H = 54;

function solid(shade: number) {
  return sharp({
    create: { width: W, height: H, channels: 3, background: { r: shade, g: 40, b: 90 } },
  });
}

/** `frames` vertically-stacked pages, the layout sharp encodes as an animation. */
async function stackedFrames(frames: number) {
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

async function animatedWebp(frames = 3) {
  const { raw, opts } = await stackedFrames(frames);
  return sharp(raw, { raw: { ...opts, pageHeight: H } } as never)
    .webp({ loop: 0, delay: Array(frames).fill(100) })
    .toBuffer();
}

async function animatedGif(frames = 3) {
  const { raw, opts } = await stackedFrames(frames);
  return sharp(raw, { raw: { ...opts, pageHeight: H } } as never)
    .gif({ loop: 0 })
    .toBuffer();
}

function pngChunks(png: Buffer) {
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

function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function fcTL(sequence: number) {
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
async function apng(frameShades: number[], declaredFrames = frameShades.length) {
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

const STILLS = {
  png: () => solid(10).png().toBuffer(),
  jpeg: () => solid(10).jpeg().toBuffer(),
  webp: () => solid(10).webp().toBuffer(),
  // An APNG container whose acTL declares ONE frame renders as a still.
  'single-frame apng': () => apng([10], 1),
};

const ANIMATED = {
  'animated webp': () => animatedWebp(),
  // Two frames: the lowest count that is animation, so a `> 2` style bound is caught.
  'two-frame webp': () => animatedWebp(2),
  apng: () => apng([10, 200]),
};

/** The `Image.metadata` createImage would write for its last call: metadata + the server-owned reading. */
function writtenMetadata() {
  const arg = mockCreateImage.mock.calls[0][0] as {
    metadata: Record<string, unknown>;
    storedObjectReading?: StoredObjectReading | null;
  };
  return withStoredObjectReading(arg.metadata, arg.storedObjectReading) as Record<string, unknown>;
}

const OWNER = 42;
const KEY = '55555555-5555-4555-8555-555555555555';

beforeEach(() => {
  store.clear();
  storeOutage = null;
  mockCreateImage.mockReset().mockResolvedValue({ id: 777 });
  mockUploadToStore.mockReset().mockResolvedValue({ key: 'imported-key' });
  mockSafeFetch.mockReset();
  mockDb.appListing.findUnique.mockReset().mockResolvedValue(null);
  mockDb.appListing.findFirst.mockReset().mockResolvedValue(null);
  mockDb.appListing.update.mockReset().mockResolvedValue({});
  mockDb.image.findUnique.mockReset().mockResolvedValue(null);
  mockDb.image.findMany.mockReset().mockResolvedValue([]);
});

describe('the fixtures are what they claim (validated by sharp, independently of the code under test)', () => {
  it('sharp sees the WebP/GIF animations and the stills as stills', async () => {
    expect((await sharp(await animatedWebp()).metadata()).pages).toBe(3);
    expect((await sharp(await animatedWebp(2)).metadata()).pages).toBe(2);
    expect((await sharp(await animatedGif()).metadata()).pages).toBe(3);
    expect((await sharp(await STILLS.webp()).metadata()).pages).toBeUndefined();
  });

  it('an APNG decodes as a plain one-page PNG to sharp — the blind spot the chunk walk exists for', async () => {
    const meta = await sharp(await ANIMATED.apng()).metadata();
    expect(meta).toMatchObject({ format: 'png', width: W, height: H });
    expect(meta.pages).toBeUndefined();
  });
});

describe('apngFrameCount / isAnimatedRaster', () => {
  it('reads the acTL frame count, and 0 for anything without one', async () => {
    expect(apngFrameCount(await apng([10, 200, 90]))).toBe(3);
    expect(apngFrameCount(await apng([10], 1))).toBe(1);
    expect(apngFrameCount(await STILLS.png())).toBe(0);
    expect(apngFrameCount(await STILLS.webp())).toBe(0);
    expect(apngFrameCount(Buffer.alloc(0))).toBe(0);
    // Truncated mid-chunk: never throws, never invents frames.
    expect(apngFrameCount((await apng([10, 200])).subarray(0, 40))).toBe(0);
  });

  it('only counts an acTL that comes before the image data', async () => {
    // A still PNG with an acTL appended AFTER IDAT is not an APNG.
    const still = await STILLS.png();
    const acTL = Buffer.alloc(8);
    acTL.writeUInt32BE(5, 0);
    const iendAt = still.length - 12;
    const late = Buffer.concat([
      still.subarray(0, iendAt),
      chunk('acTL', acTL),
      still.subarray(iendAt),
    ]);
    expect(apngFrameCount(late)).toBe(0);
  });

  it('pages > 1 is animated whatever the format; a png needs acTL > 1', async () => {
    const png = await STILLS.png();
    expect(isAnimatedRaster({ format: 'webp', pages: 2 }, png)).toBe(true);
    expect(isAnimatedRaster({ format: 'webp', pages: 1 }, png)).toBe(false);
    expect(isAnimatedRaster({ format: 'webp' }, png)).toBe(false);
    expect(isAnimatedRaster({ format: 'png' }, await apng([10, 200]))).toBe(true);
    // The same APNG bytes under a non-png format label are not read as PNG.
    expect(isAnimatedRaster({ format: 'webp' }, await apng([10, 200]))).toBe(false);
  });
});

describe('persistListingAssetImage refuses animated bytes, whatever the client said', () => {
  async function persist() {
    return persistListingAssetImage({
      // The client CLAIMS a still PNG; only the stored bytes are believed.
      input: { url: KEY, name: 'cover.png', width: W, height: H, mimeType: 'image/png' },
      userId: OWNER,
    } as never);
  }

  for (const [name, make] of Object.entries(ANIMATED)) {
    it(`refuses ${name}`, async () => {
      store.set(KEY, await make());
      await expect(persist()).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: ANIMATED_REFUSAL,
      });
      expect(mockCreateImage).not.toHaveBeenCalled();
    });
  }

  it('an animated GIF stays refused (by the existing format allowlist)', async () => {
    store.set(KEY, await animatedGif());
    await expect(persist()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  for (const [name, make] of Object.entries(STILLS)) {
    it(`accepts a still ${name}`, async () => {
      store.set(KEY, await make());
      await expect(persist()).resolves.toEqual({ imageId: 777 });
      expect(mockCreateImage).toHaveBeenCalledTimes(1);
      const metadata = writtenMetadata();
      expect(metadata.storedAnimated).toBe(false);
    });
  }
});

describe('ingestListingAssetFromUrl refuses an animated OG image (its bytes are stored as fetched)', () => {
  async function ingest(bytes: Buffer) {
    mockSafeFetch.mockResolvedValue({ bytes, finalUrl: 'https://example.test/og.webp' });
    return ingestListingAssetFromUrl({
      input: { url: 'https://example.test/og.webp', kind: 'cover' },
      userId: OWNER,
    } as never);
  }

  for (const [name, make] of Object.entries(ANIMATED)) {
    it(`refuses ${name} before anything is stored`, async () => {
      await expect(ingest(await make())).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: ANIMATED_REFUSAL,
      });
      expect(mockUploadToStore).not.toHaveBeenCalled();
      expect(mockCreateImage).not.toHaveBeenCalled();
    });
  }

  it('imports a still', async () => {
    await expect(ingest(await STILLS.webp())).resolves.toEqual({ imageId: 777 });
    expect(mockUploadToStore).toHaveBeenCalledTimes(1);
  });
});

/**
 * SEAM: a block upload keeps animated bytes (a block may show motion), and a row from
 * there is attachable as listing media. The block persist RECORDS the reading, the
 * listing attach READS it — so the pair is run end to end: the real block persist
 * writes the metadata, that exact blob goes on the row the real `setListingCover` loads.
 */
describe('a block-uploaded animated image cannot be attached as a listing cover', () => {
  const LISTING = {
    id: 'apl_1',
    kind: 'onsite',
    slug: 's',
    name: 'n',
    category: null,
    contentRating: null,
    userId: OWNER,
    iconId: null,
    coverId: null,
  };

  async function blockPersistThenAttachAsCover(bytes: Buffer) {
    store.set(KEY, bytes);
    await persistBlockUploadImage({ input: { url: KEY } as never, userId: OWNER });
    const metadata = writtenMetadata();
    mockDb.appListing.findUnique.mockResolvedValue(LISTING);
    mockDb.image.findUnique.mockResolvedValue({
      id: 500,
      userId: OWNER,
      url: KEY,
      type: 'image',
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      metadata,
      ingestion: 'Scanned',
      nsfwLevel: 1,
    });
    return {
      metadata,
      attach: () =>
        setListingCover({ listingId: 'apl_1', imageId: 500 }, {
          id: OWNER,
          isModerator: false,
        } as never),
    };
  }

  for (const [name, make] of Object.entries(ANIMATED)) {
    it(`${name}: the block upload is kept, the cover attach is refused`, async () => {
      const { metadata, attach } = await blockPersistThenAttachAsCover(await make());
      expect(metadata.storedAnimated).toBe(true);
      await expect(attach()).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: ANIMATED_REFUSAL,
      });
      expect(mockDb.appListing.update).not.toHaveBeenCalled();
    });
  }

  it('control: a still block upload attaches as the cover', async () => {
    const { metadata, attach } = await blockPersistThenAttachAsCover(await STILLS.webp());
    expect(metadata.storedAnimated).toBe(false);
    await expect(attach()).resolves.toMatchObject({ status: 'attached', coverId: 500 });
  });
});

/**
 * FAIL-CLOSED for rows that recorded NO animation reading — written before readings
 * existed, or by a path that never measured its bytes (block generation outputs and
 * sources, ordinary site uploads attached by id). The attach gate measures the stored
 * object itself, through the real probe, and refuses on motion OR on bytes it cannot
 * read. Rows are built directly with a metadata blob that carries no reading.
 */
describe('a row with no recorded reading is measured at attach', () => {
  const LISTING = {
    id: 'apl_2',
    kind: 'onsite',
    slug: 's2',
    name: 'n2',
    category: null,
    contentRating: null,
    userId: OWNER,
    iconId: null,
    coverId: null,
  };
  const owner = { id: OWNER, isModerator: false } as never;

  function unrecordedRow(metadata: Record<string, unknown> = { size: 1000 }) {
    mockDb.appListing.findUnique.mockResolvedValue(LISTING);
    mockDb.image.findUnique.mockResolvedValue({
      id: 610,
      userId: OWNER,
      url: KEY,
      type: 'image',
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      metadata,
      ingestion: 'Scanned',
      nsfwLevel: 1,
    });
  }
  const attach = () => setListingCover({ listingId: 'apl_2', imageId: 610 }, owner);
  const gets = () =>
    mockS3Send.mock.calls.filter(([command]) => command instanceof GetObjectCommand).length;

  for (const [name, make] of Object.entries(ANIMATED)) {
    it(`refuses an unrecorded ${name}`, async () => {
      store.set(KEY, await make());
      unrecordedRow();
      await expect(attach()).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: ANIMATED_REFUSAL,
      });
      expect(mockDb.appListing.update).not.toHaveBeenCalled();
    });
  }

  it('allows an unrecorded still', async () => {
    store.set(KEY, await STILLS.webp());
    unrecordedRow();
    await expect(attach()).resolves.toMatchObject({ status: 'attached', coverId: 610 });
  });

  it('refuses an unrecorded row whose bytes cannot be read', async () => {
    unrecordedRow(); // nothing stored at KEY
    await expect(attach()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "we couldn't read that cover to check it — upload it again",
    });
    expect(mockDb.appListing.update).not.toHaveBeenCalled();
  });

  it('refuses, as retryable, when the store cannot be consulted to measure an unrecorded row', async () => {
    store.set(KEY, await STILLS.webp());
    unrecordedRow();
    storeOutage = Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 503 } });
    await expect(attach()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: "we couldn't read that cover back to check it — try again",
    });
    expect(mockDb.appListing.update).not.toHaveBeenCalled();
  });

  /**
   * The reading is TRUSTED, so it must never come from a client. A client's image create
   * passes `metadata` through `stripBlockProvenanceMetadata` (`imageSchema`'s transform, and
   * again inside `createImage`), which drops server-owned keys; a forged `storedAnimated: false`
   * (and `storedEtag`) therefore never reaches the row, and the attach gate measures the bytes.
   */
  it('a CLIENT-forged still reading is stripped, so an animated upload is still measured and refused', async () => {
    store.set(KEY, await animatedWebp());
    const clientMetadata = { size: 1000, storedAnimated: false, storedEtag: 'forged-tag' };
    const written = withStoredObjectReading(stripBlockProvenanceMetadata(clientMetadata), null);
    expect(written).toEqual({ size: 1000 });
    unrecordedRow(written as Record<string, unknown>);
    await expect(attach()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: ANIMATED_REFUSAL,
    });
  });

  it('a recorded still reading is trusted: no read of the bytes at attach', async () => {
    store.set(KEY, await animatedWebp()); // what the bytes are does not get asked
    unrecordedRow({ size: 1000, storedAnimated: false });
    mockS3Send.mockClear();
    await expect(attach()).resolves.toMatchObject({ status: 'attached', coverId: 610 });
    expect(gets()).toBe(0);
  });
});
