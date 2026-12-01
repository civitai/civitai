import { createHash } from 'crypto';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as LoggingClient from '~/server/logging/client';
import type * as S3Utils from '~/utils/s3-utils';

/**
 * A listing COVER may be a short MP4/WebM loop. These drive the REAL persist proc and the REAL
 * attach procs with only the object store, the video probe (the orchestrator's ffprobe) and
 * `createImage` replaced, so the container sniff, the byte cap, the running-time cap and the
 * attach-time re-validation all run for real.
 *
 * Every expectation is a LITERAL — the row `createImage` receives, the refusal text — never a
 * value read back from the code under test. Fixture sizes and durations sit on BOTH sides of each
 * cap and are distinct from the caps themselves.
 */

const { mockDb, mockCreateImage, mockS3Send, mockProbeVideo } = vi.hoisted(() => {
  const db = {
    appListing: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      update: vi.fn(async (..._a: unknown[]) => ({})),
    },
    appListingScreenshot: {
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
      count: vi.fn(async (..._a: unknown[]) => 0),
      create: vi.fn(async (..._a: unknown[]) => ({})),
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
    mockCreateImage: vi.fn(async (..._a: unknown[]) => ({ id: 901 })),
    mockS3Send: vi.fn(),
    mockProbeVideo: vi.fn(),
  };
});

vi.mock('~/server/db/client', () => ({ dbRead: mockDb, dbWrite: mockDb }));
vi.mock('~/server/logging/client', async (importOriginal) => ({
  ...(await importOriginal<typeof LoggingClient>()),
  logToAxiom: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/image.service', () => ({ createImage: mockCreateImage }));
vi.mock('~/server/services/video-dimensions', () => ({ probeVideoDimensions: mockProbeVideo }));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getImageUploadBackend: async () => ({
    s3: { send: mockS3Send },
    bucket: 'test-image-bucket',
    backend: 'backblaze' as const,
  }),
}));

import {
  addListingScreenshot,
  setListingCover,
  setListingIcon,
} from '../app-listing-assets.service';
import { persistListingAssetImage } from '../offsite-listing.service';

// ---------------------------------------------------------------------------
// A store that answers a ranged GET the way S3 does: the requested prefix, plus the WHOLE
// object's size in `Content-Range`. A large object is never materialised — only its prefix and
// its declared length — so a 9 MiB fixture costs nothing.
// ---------------------------------------------------------------------------

type Stored = { prefix: Buffer; size: number };
const store = new Map<string, Stored>();
const etagOf = (o: Stored) =>
  `"${createHash('md5').update(o.prefix).update(String(o.size)).digest('hex')}"`;

mockS3Send.mockImplementation(async (command: unknown) => {
  const input = (command as { input: { Key: string; Range?: string } }).input;
  const object = store.get(input.Key);
  if (!object) {
    throw Object.assign(new Error('NoSuchKey'), {
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });
  }
  if (command instanceof HeadObjectCommand) return { ETag: etagOf(object) };
  if (command instanceof GetObjectCommand) {
    const last = Number(/bytes=0-(\d+)/.exec(input.Range ?? '')?.[1] ?? object.size - 1);
    const body = object.prefix.subarray(0, Math.min(last + 1, object.prefix.length));
    return {
      Body: { transformToByteArray: async () => new Uint8Array(body) },
      ContentRange: `bytes 0-${body.length - 1}/${object.size}`,
      ETag: etagOf(object),
    };
  }
  throw new Error('unexpected S3 command');
});

/** An ISO-BMFF file start: a `ftyp` box with major brand `isom` — what every MP4 begins with. */
function mp4Head() {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftyp', 4, 'latin1');
  ftyp.write('isom', 8, 'latin1');
  ftyp.writeUInt32BE(0x200, 12);
  ftyp.write('isom', 16, 'latin1');
  ftyp.write('avc1', 20, 'latin1');
  return Buffer.concat([ftyp, Buffer.alloc(2000, 7)]);
}

/** An EBML header whose DocType is `webm` — what every WebM begins with. */
function webmHead() {
  const docType = Buffer.from([0x42, 0x82, 0x84, ...Buffer.from('webm', 'latin1')]);
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f]),
    docType,
    Buffer.alloc(2000, 3),
  ]);
}

const MiB = 1024 * 1024;
const KEY = '66666666-6666-4666-8666-666666666666';
const OWNER = 42;
const owner = { id: OWNER, isModerator: false } as never;

function putVideo(prefix: Buffer, size: number) {
  store.set(KEY, { prefix, size });
}

async function persistDeclared(mimeType: string) {
  return persistListingAssetImage({
    input: { url: KEY, name: 'cover.mp4', mimeType, width: 1, height: 1 },
    userId: OWNER,
  } as never);
}

beforeEach(() => {
  store.clear();
  mockCreateImage.mockReset().mockResolvedValue({ id: 901 });
  mockProbeVideo.mockReset();
  mockDb.appListing.findUnique.mockReset().mockResolvedValue(null);
  mockDb.appListing.findFirst.mockReset().mockResolvedValue(null);
  mockDb.appListing.update.mockReset().mockResolvedValue({});
  mockDb.appListingScreenshot.count.mockReset().mockResolvedValue(0);
  mockDb.appListingScreenshot.create.mockReset().mockResolvedValue({});
  mockDb.image.findUnique.mockReset().mockResolvedValue(null);
});

describe('persistListingAssetImage — a declared video takes the cover-video path', () => {
  it('stores a short MP4 as a VIDEO row, every value measured server-side', async () => {
    putVideo(mp4Head(), Math.round(3.5 * MiB));
    mockProbeVideo.mockResolvedValue({ width: 1280, height: 720, duration: 6.25 });

    await expect(persistDeclared('video/mp4')).resolves.toEqual({ imageId: 901 });

    expect(mockProbeVideo).toHaveBeenCalledWith(KEY);
    expect(mockCreateImage).toHaveBeenCalledTimes(1);
    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    expect(arg).toMatchObject({
      url: KEY,
      type: 'video',
      width: 1280,
      height: 720,
      mimeType: 'video/mp4',
      userId: OWNER,
    });
    expect(arg.metadata).toMatchObject({ size: 3670016, duration: 6.25 });
    expect(typeof (arg.metadata as Record<string, unknown>).storedEtag).toBe('string');
  });

  it('identifies a WebM from its bytes even when the client called it an MP4', async () => {
    putVideo(webmHead(), 2 * MiB);
    mockProbeVideo.mockResolvedValue({ width: 1600, height: 900, duration: 4 });

    await persistDeclared('video/mp4');

    expect(mockCreateImage.mock.calls[0][0]).toMatchObject({
      type: 'video',
      mimeType: 'video/webm',
    });
  });

  it('refuses a file over 8 MiB without probing it', async () => {
    putVideo(mp4Head(), 9 * MiB);
    await expect(persistDeclared('video/mp4')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'that video is over the 8 MiB limit for a cover video',
    });
    expect(mockProbeVideo).not.toHaveBeenCalled();
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('accepts one just under 8 MiB (the cap is not off by a unit)', async () => {
    putVideo(mp4Head(), 8 * MiB);
    mockProbeVideo.mockResolvedValue({ width: 1280, height: 720, duration: 3 });
    await expect(persistDeclared('video/mp4')).resolves.toEqual({ imageId: 901 });
  });

  it('refuses a video longer than 10 s', async () => {
    putVideo(mp4Head(), 3 * MiB);
    mockProbeVideo.mockResolvedValue({ width: 1280, height: 720, duration: 12.5 });
    await expect(persistDeclared('video/mp4')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'cover video is 12.5s long (max 10s)',
    });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('refuses a video whose length the probe could not read', async () => {
    putVideo(mp4Head(), 3 * MiB);
    mockProbeVideo.mockResolvedValue({ width: 1280, height: 720 });
    await expect(persistDeclared('video/mp4')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "cover video's length could not be read — upload it again",
    });
  });

  it('refuses when the probe has no answer at all', async () => {
    putVideo(mp4Head(), 3 * MiB);
    mockProbeVideo.mockResolvedValue(null);
    await expect(persistDeclared('video/mp4')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message:
        "We couldn't read that video's size and length. Try again, or upload a different MP4 or WebM.",
    });
  });

  it('refuses bytes that are not MP4/WebM, whatever the client declared', async () => {
    const png = await sharp({
      create: { width: 64, height: 36, channels: 3, background: { r: 9, g: 9, b: 9 } },
    })
      .png()
      .toBuffer();
    putVideo(png, png.byteLength);
    await expect(persistDeclared('video/mp4')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "That video couldn't be read. Try a different MP4 or WebM.",
    });
    expect(mockProbeVideo).not.toHaveBeenCalled();
  });

  it('an undeclared upload still takes the image path (a video there is unreadable as an image)', async () => {
    putVideo(mp4Head(), 3 * MiB);
    await expect(persistDeclared('image/png')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockProbeVideo).not.toHaveBeenCalled();
    expect(mockCreateImage).not.toHaveBeenCalled();
  });
});

/**
 * SEAM: the row the persist path writes is the row the attach gate validates. The metadata blob
 * `createImage` received is put, verbatim, on the row the real attach procs load.
 */
describe('a persisted video attaches as the COVER only', () => {
  const LISTING = {
    id: 'apl_v1',
    kind: 'onsite',
    slug: 's',
    name: 'n',
    category: null,
    contentRating: null,
    userId: OWNER,
    iconId: null,
    coverId: null,
  };

  async function persistedVideoRow(width: number, height: number) {
    putVideo(mp4Head(), 3 * MiB);
    mockProbeVideo.mockResolvedValue({ width, height, duration: 5 });
    await persistDeclared('video/mp4');
    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    mockDb.appListing.findUnique.mockResolvedValue(LISTING);
    mockDb.image.findUnique.mockResolvedValue({
      id: 600,
      userId: OWNER,
      url: KEY,
      type: arg.type,
      width: arg.width,
      height: arg.height,
      mimeType: arg.mimeType,
      metadata: arg.metadata,
      ingestion: 'Scanned',
      nsfwLevel: 1,
    });
  }

  it('attaches as the cover', async () => {
    await persistedVideoRow(1280, 720);
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).resolves.toMatchObject({ status: 'attached', coverId: 600 });
  });

  it('is held to the cover geometry like an image cover', async () => {
    await persistedVideoRow(720, 1280);
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'cover must be landscape (aspect 0.56 outside 1.3–2.4)',
    });
  });

  it('is refused as an icon', async () => {
    await persistedVideoRow(1280, 720);
    await expect(
      setListingIcon({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'icon must be an image — only the cover can be a video',
    });
    expect(mockDb.appListing.update).not.toHaveBeenCalled();
  });

  it('is refused as a screenshot', async () => {
    await persistedVideoRow(1280, 720);
    await expect(
      addListingScreenshot({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'screenshot must be an image — only the cover can be a video',
    });
    expect(mockDb.appListingScreenshot.create).not.toHaveBeenCalled();
  });

  it('a video row nothing measured the length of is refused at attach', async () => {
    mockDb.appListing.findUnique.mockResolvedValue(LISTING);
    mockDb.image.findUnique.mockResolvedValue({
      id: 600,
      userId: OWNER,
      url: KEY,
      type: 'video',
      width: 1280,
      height: 720,
      mimeType: 'video/mp4',
      metadata: { size: 1000 },
      ingestion: 'Scanned',
      nsfwLevel: 1,
    });
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "cover video's length could not be read — upload it again",
    });
  });
});
