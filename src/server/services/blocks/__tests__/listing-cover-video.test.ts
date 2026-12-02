import { createHash } from 'crypto';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as S3Utils from '~/utils/s3-utils';

/**
 * A listing COVER may be a short MP4/WebM loop. These are its REFUSALS: everything that stops
 * before `createImage`, driven through the real persist proc and the real attach procs with only
 * process boundaries replaced (the object store, the client env, the canonical `dbMock`) and the
 * site's video probe passed in. Accepted persists and the persist→attach seam need `createImage`,
 * so they live in `listing-asset-upload-integrity.test.ts`.
 *
 * Every expectation is a LITERAL. Fixture sizes and durations sit on both sides of each cap.
 */

const { mockS3Send } = vi.hoisted(() => ({ mockS3Send: vi.fn() }));

vi.mock('~/env/client', () => ({ env: { NEXT_PUBLIC_IMAGE_LOCATION: 'https://image.test' } }));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getImageUploadBackend: async () => ({
    s3: { send: mockS3Send },
    bucket: 'test-image-bucket',
    backend: 'backblaze' as const,
  }),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  addListingScreenshot,
  setListingCover,
  setListingIcon,
} from '../app-listing-assets.service';
import { persistListingAssetImage } from '../offsite-listing.service';
import { MiB, mp4Head } from './cover-video.fixtures';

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

const KEY = '66666666-6666-4666-8666-666666666666';
const OWNER = 42;
const owner = { id: OWNER, isModerator: false } as never;
const probeVideo = vi.fn();

function putVideo(prefix: Buffer, size: number) {
  store.set(KEY, { prefix, size });
}

async function persistDeclared(mimeType: string) {
  return persistListingAssetImage({
    input: { url: KEY, name: 'cover.mp4', mimeType, width: 1, height: 1 },
    userId: OWNER,
    probeVideo,
  } as never);
}

beforeEach(() => {
  store.clear();
  probeVideo.mockReset();
  // The canonical dbMock is reset per FILE, not per test: clear what this file asserts on.
  dbMock.dbWrite.appListing.update.mockClear();
  dbMock.dbWrite.appListingScreenshot.create.mockClear();
});

describe('persistListingAssetImage — a declared video is refused before anything is stored', () => {
  it('refuses a file over 8 MiB without probing it', async () => {
    putVideo(mp4Head(), 9 * MiB);
    await expect(persistDeclared('video/mp4')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'that video is over the 8 MiB limit for a cover video',
    });
    expect(probeVideo).not.toHaveBeenCalled();
  });

  it('refuses a video longer than 10 s', async () => {
    putVideo(mp4Head(), 3 * MiB);
    probeVideo.mockResolvedValue({ width: 1280, height: 720, duration: 12.5 });
    await expect(persistDeclared('video/mp4')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'cover video is 12.5s long (max 10s)',
    });
  });

  it('refuses a video whose length the probe could not read', async () => {
    putVideo(mp4Head(), 3 * MiB);
    probeVideo.mockResolvedValue({ width: 1280, height: 720 });
    await expect(persistDeclared('video/mp4')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "cover video's length could not be read — upload it again",
    });
  });

  it('refuses when the probe has no answer at all', async () => {
    putVideo(mp4Head(), 3 * MiB);
    probeVideo.mockResolvedValue(null);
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
    expect(probeVideo).not.toHaveBeenCalled();
  });

  it('an undeclared upload still takes the image path (a video there is unreadable as an image)', async () => {
    // The whole object is the MP4 head, well under every image cap, so the refusal is the image
    // decoder's, not a size check that would fire on either path.
    const head = mp4Head();
    putVideo(head, head.byteLength);
    await expect(persistDeclared('image/png')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "That image couldn't be read. Try a different PNG, JPEG or WebP.",
    });
    expect(probeVideo).not.toHaveBeenCalled();
  });
});

/**
 * A video row as the cover-video persist writes it — measured size and running time, and the
 * server-owned reading `storedAnimated: true` — is refused everywhere but the cover, and as a
 * cover is held to the cover's geometry. (That it ATTACHES as a cover is pinned in the
 * persist→attach seam in listing-asset-upload-integrity.test.ts.)
 */
describe('a video row attaches as the COVER only', () => {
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

  function videoRow(
    width: number,
    height: number,
    metadata: Record<string, unknown> = { size: 3 * MiB, duration: 5, storedAnimated: true },
    mimeType = 'video/mp4'
  ) {
    dbMock.dbRead.appListing.findUnique.mockResolvedValue(LISTING);
    dbMock.dbWrite.appListing.findUnique.mockResolvedValue(LISTING);
    dbMock.dbRead.image.findUnique.mockResolvedValue({
      id: 600,
      userId: OWNER,
      url: KEY,
      type: 'video',
      width,
      height,
      mimeType,
      metadata,
      ingestion: 'Scanned',
      nsfwLevel: 1,
    });
  }

  it('is held to the cover geometry like an image cover', async () => {
    videoRow(720, 1280);
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'cover must be landscape (aspect 0.56 outside 1.3–2.4)',
    });
  });

  it('is refused as an icon', async () => {
    videoRow(1280, 720);
    await expect(
      setListingIcon({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'icon must be an image — only the cover can be a video',
    });
    expect(dbMock.dbWrite.appListing.update).not.toHaveBeenCalled();
  });

  it('is refused as a screenshot', async () => {
    videoRow(1280, 720);
    await expect(
      addListingScreenshot({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'screenshot must be an image — only the cover can be a video',
    });
    expect(dbMock.dbWrite.appListingScreenshot.create).not.toHaveBeenCalled();
  });

  /**
   * The attach gate is the ONLY check a video row from elsewhere (attached by id) meets, so each of
   * its rules is pinned here, not only through the persist path (which stops at its own caps
   * first). Fixture values overshoot each boundary; the accepted case sits exactly on one.
   */
  it('a video row over the 8 MiB cover-video cap is refused at attach', async () => {
    videoRow(1280, 720, { size: 9 * MiB, duration: 5, storedAnimated: true });
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'cover video is 9437184 bytes (max 8388608)',
    });
  });

  it('a video row of a container outside MP4/WebM is refused at attach', async () => {
    videoRow(1280, 720, undefined, 'video/quicktime');
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'unsupported cover video type "video/quicktime" (allowed: video/mp4, video/webm)',
    });
  });

  it('a video row running exactly 10 s attaches; 10.1 s is refused', async () => {
    videoRow(1280, 720, { size: 3 * MiB, duration: 10, storedAnimated: true });
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).resolves.toMatchObject({ status: 'attached', coverId: 600 });

    videoRow(1280, 720, { size: 3 * MiB, duration: 10.1, storedAnimated: true });
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'cover video is 10.1s long (max 10s)',
    });
  });

  it('a video row nothing measured the length of is refused at attach', async () => {
    videoRow(1280, 720, { size: 1000, storedAnimated: true });
    await expect(
      setListingCover({ listingId: 'apl_v1', imageId: 600 }, owner)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "cover video's length could not be read — upload it again",
    });
  });
});
