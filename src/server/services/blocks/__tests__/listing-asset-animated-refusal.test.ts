import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as S3Utils from '~/utils/s3-utils';

/**
 * Listing media is shown as a still everywhere, so an animated image must not become
 * one — and the refusal has to hold on the SERVER, against the stored bytes, because
 * the browser's animated-WebP check is skipped for moderators, never runs for the CLI,
 * and an APNG passes every format check as a plain PNG.
 *
 * Every fixture is a REAL encoded image (`animated-image.fixtures.ts`). Each path runs
 * through its real proc with only process boundaries replaced — the object store, the
 * client env, and the database (the canonical `dbMock`) — and the OG import's fetch passed
 * in, so the decode and the frame count run for real.
 *
 * Paths covered here: the listing upload persist's refusal, the OG-image URL import, and the
 * attach gate's own measurement of a row that recorded no reading. The persist's ACCEPTED
 * rows and the block-upload → listing-attach seam need `createImage`, so they live beside the
 * other persist→attach seam cases in `listing-asset-upload-integrity.test.ts`.
 */

const { mockS3Send, mockUploadToStore } = vi.hoisted(() => ({
  mockS3Send: vi.fn(),
  mockUploadToStore: vi.fn(
    async (..._a: unknown[]): Promise<{ key: string }> => ({
      key: 'imported-key',
    })
  ),
}));

vi.mock('~/env/client', () => ({ env: { NEXT_PUBLIC_IMAGE_LOCATION: 'https://image.test' } }));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getImageUploadBackend: async () => ({
    s3: { send: mockS3Send },
    bucket: 'test-image-bucket',
    backend: 'backblaze' as const,
  }),
  uploadImageBufferToStore: mockUploadToStore,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { setListingCover } from '../app-listing-assets.service';
import { ingestListingAssetFromUrl } from '../listing-meta.service';
import { persistListingAssetImage } from '../offsite-listing.service';
import { withStoredObjectReading } from '../stored-object-integrity';
import { apngFrameCount, isAnimatedRaster } from '~/server/utils/image-animation';
import { stripBlockProvenanceMetadata } from '~/shared/utils/block-provenance-metadata';
import {
  ANIMATED,
  animatedGif,
  animatedWebp,
  apng,
  chunk,
  H,
  STILLS,
  W,
} from './animated-image.fixtures';

/** Pinned literally, not imported: the wording is the contract under test. */
const ANIMATED_REFUSAL =
  "animated images can't be used as listing media — upload a still PNG, JPEG or WebP, or an MP4 or WebM video for an animated cover";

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

const OWNER = 42;
const KEY = '55555555-5555-4555-8555-555555555555';

beforeEach(() => {
  store.clear();
  storeOutage = null;
  mockS3Send.mockClear();
  // The canonical dbMock is reset per FILE, not per test: clear the write this file asserts on.
  dbMock.dbWrite.appListing.update.mockClear();
  mockUploadToStore.mockReset().mockResolvedValue({ key: 'imported-key' });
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

// #11237 is where listing media was decided still-only (animated images refused at every ingest and at attach).
describe('persistListingAssetImage refuses animated bytes, whatever the client said', () => {
  async function persist() {
    return persistListingAssetImage({
      // The client CLAIMS a still PNG; only the stored bytes are believed.
      input: { url: KEY, name: 'cover.png', width: W, height: H, mimeType: 'image/png' },
      userId: OWNER,
    } as never);
  }

  // A refusal throws before `createImage` is imported, so nothing is written. The accepted
  // stills are pinned in listing-asset-upload-integrity.test.ts, which records createImage.
  for (const [name, make] of Object.entries(ANIMATED)) {
    it(`refuses ${name}`, async () => {
      store.set(KEY, await make());
      await expect(persist()).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: ANIMATED_REFUSAL,
      });
    });
  }

  it('an animated GIF stays refused (by the existing format allowlist)', async () => {
    store.set(KEY, await animatedGif());
    await expect(persist()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('ingestListingAssetFromUrl refuses an animated OG image (its bytes are stored as fetched)', () => {
  /** A sentinel the store upload throws, so "got past every check" is observable without a DB. */
  const PAST_THE_CHECKS = new Error('reached the store upload');

  async function ingest(bytes: Buffer) {
    return ingestListingAssetFromUrl({
      input: { url: 'https://example.test/og.webp', kind: 'cover' },
      userId: OWNER,
      fetchImage: (async () => ({ bytes, finalUrl: 'https://example.test/og.webp' })) as never,
    } as never);
  }

  for (const [name, make] of Object.entries(ANIMATED)) {
    it(`refuses ${name} before anything is stored`, async () => {
      await expect(ingest(await make())).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: ANIMATED_REFUSAL,
      });
      expect(mockUploadToStore).not.toHaveBeenCalled();
    });
  }

  it('a still gets past the animation check to the store upload', async () => {
    mockUploadToStore.mockRejectedValue(PAST_THE_CHECKS);
    await expect(ingest(await STILLS.webp())).rejects.toBe(PAST_THE_CHECKS);
    expect(mockUploadToStore).toHaveBeenCalledTimes(1);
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
    dbMock.dbRead.appListing.findUnique.mockResolvedValue(LISTING);
    dbMock.dbWrite.appListing.findUnique.mockResolvedValue(LISTING);
    dbMock.dbRead.image.findUnique.mockResolvedValue({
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
      expect(dbMock.dbWrite.appListing.update).not.toHaveBeenCalled();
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
    expect(dbMock.dbWrite.appListing.update).not.toHaveBeenCalled();
  });

  it('an unrecorded row too large to measure gets the size-cap refusal, not "upload it again"', async () => {
    // Over the loosest listing cap (4 MiB), so the probe stops at its ranged read: re-uploading
    // the same file would fail again, so the message has to name the cap.
    const tooBig = Buffer.concat([await STILLS.png(), Buffer.alloc(4 * 1024 * 1024)]);
    store.set(KEY, tooBig);
    unrecordedRow();
    await expect(attach()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `cover is ${tooBig.byteLength} bytes (max 4194304)`,
    });
    expect(dbMock.dbWrite.appListing.update).not.toHaveBeenCalled();
  });

  it('refuses, as retryable, when the store cannot be consulted to measure an unrecorded row', async () => {
    store.set(KEY, await STILLS.webp());
    unrecordedRow();
    storeOutage = Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 503 } });
    await expect(attach()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: "we couldn't read that cover back to check it — try again",
    });
    expect(dbMock.dbWrite.appListing.update).not.toHaveBeenCalled();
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
