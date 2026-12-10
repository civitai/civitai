import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import sharp from 'sharp';
import type { VideoDimensions } from '~/server/services/video-dimensions';
import type * as S3Utils from '~/utils/s3-utils';

const { probeMock, s3Send } = vi.hoisted(() => ({
  probeMock: vi.fn<(url: string) => Promise<VideoDimensions | null>>(),
  s3Send: vi.fn(),
}));

vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getImageUploadBackend: async () => ({
    s3: { send: s3Send },
    bucket: 'test-image-bucket',
    backend: 'backblaze' as const,
  }),
}));

vi.mock('~/server/utils/created-image-media-probe', () => ({
  probeCreatedImageMedia: vi.fn(async () => 'present'),
}));
vi.mock('~/server/services/video-dimensions', () => ({ probeVideoDimensions: probeMock }));

import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  createImage,
  fillImageDimensions,
  fillVideoDimensions,
} from '~/server/services/image.service';
import { computeImageBlurhash } from '~/server/utils/image-blurhash';

const UPLOAD_URL = '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33';
const CREATED_ID = 4242;

/** The UPDATE "Image" a dimension fill wrote, as text + bound values. */
function dimensionWrite() {
  const call = vi
    .mocked(dbMock.dbWrite.$executeRaw)
    .mock.calls.find(([strings]) =>
      (strings as TemplateStringsArray).join('').includes('UPDATE "Image"')
    );
  if (!call) return undefined;
  const [strings, ...values] = call as unknown as [TemplateStringsArray, ...unknown[]];
  return Prisma.sql(strings, ...(values as Prisma.Sql[]));
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.image.create.mockResolvedValue({ id: CREATED_ID } as never);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1 as never);
});

describe('createImage — video dimensions', () => {
  it('writes the row first, then fills the dimensions without waiting on the probe', async () => {
    let answer!: (value: VideoDimensions) => void;
    probeMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    await createImage({ url: UPLOAD_URL, userId: 1, type: 'video', skipIngestion: true } as never);

    // The create returned while the probe was still pending.
    expect(dbMock.dbWrite.image.create.mock.calls[0][0].data).not.toHaveProperty('width', 640);
    expect(dimensionWrite()).toBeUndefined();

    answer({ width: 640, height: 1152, duration: 12.5 });
    await vi.waitFor(() => expect(dimensionWrite()).toBeDefined());
    expect(dimensionWrite()!.values).toEqual(expect.arrayContaining([640, 1152, 12.5, CREATED_ID]));
  });

  it('does not probe a video that already has dimensions', async () => {
    await createImage({
      url: UPLOAD_URL,
      userId: 1,
      type: 'video',
      width: 768,
      height: 1376,
      skipIngestion: true,
    } as never);

    expect(probeMock).not.toHaveBeenCalled();
  });
});

describe('fillVideoDimensions', () => {
  it('writes only to a row still missing dimensions, and keeps a recorded duration', async () => {
    probeMock.mockResolvedValue({ width: 640, height: 1152, duration: 12.5 });

    expect(await fillVideoDimensions({ id: CREATED_ID, url: UPLOAD_URL })).toEqual({
      width: 640,
      height: 1152,
      duration: 12.5,
    });

    const text = dimensionWrite()!.text.replace(/\s+/g, ' ');
    expect(text).toContain('WHERE id = $');
    expect(text).toContain('AND (width IS NULL OR height IS NULL)');
    expect(text).toContain(`WHEN metadata ? 'duration'`);
  });

  it('writes nothing when the probe has no answer', async () => {
    probeMock.mockResolvedValue(null);

    expect(await fillVideoDimensions({ id: CREATED_ID, url: UPLOAD_URL })).toBeNull();
    expect(dimensionWrite()).toBeUndefined();
  });

  it('reports nothing written when another writer filled the row first', async () => {
    probeMock.mockResolvedValue({ width: 640, height: 1152 });
    dbMock.dbWrite.$executeRaw.mockResolvedValue(0 as never);

    expect(await fillVideoDimensions({ id: CREATED_ID, url: UPLOAD_URL })).toBeNull();
  });
});

describe('image dimensions', () => {
  /** The image store answers with a real 30x20 PNG; returns its blurhash. */
  async function storePng() {
    const png = await sharp({
      create: { width: 30, height: 20, channels: 3, background: { r: 200, g: 40, b: 40 } },
    })
      .png()
      .toBuffer();
    s3Send.mockResolvedValue({
      ContentRange: `bytes 0-${png.length - 1}/${png.length}`,
      Body: { transformToByteArray: async () => new Uint8Array(png) },
    });
    return (await computeImageBlurhash(png)).hash;
  }

  it.each([
    ['no dimensions', {}],
    ['a width but no height', { width: 30 }],
  ])('createImage fills an image created with %s from its stored bytes', async (_label, over) => {
    const hash = await storePng();

    await createImage({
      url: UPLOAD_URL,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      ...over,
    } as never);

    await vi.waitFor(() => expect(dimensionWrite()).toBeDefined());
    const { text, values } = dimensionWrite()!;
    expect(text.replace(/\s+/g, ' ')).toContain('SET width = $1, height = $2,');
    expect(values.slice(0, 4)).toEqual([30, 20, hash, 'image/png']);
    expect(values.at(-1)).toBe(CREATED_ID);
    expect(probeMock).not.toHaveBeenCalled();
  });

  it('createImage does not read an image created with its dimensions', async () => {
    await storePng();

    await createImage({
      url: UPLOAD_URL,
      userId: 1,
      type: 'image',
      width: 30,
      height: 20,
      skipIngestion: true,
    } as never);
    // Control: an image without dimensions, started after it, is read and written.
    await createImage({ url: UPLOAD_URL, userId: 1, type: 'image', skipIngestion: true } as never);

    await vi.waitFor(() => expect(dimensionWrite()).toBeDefined());
    expect(s3Send).toHaveBeenCalledTimes(1);
  });

  it('fillImageDimensions writes only to a row still missing dimensions, keeping its hash and MIME type', async () => {
    await storePng();

    expect(await fillImageDimensions({ id: CREATED_ID, url: UPLOAD_URL })).toMatchObject({
      width: 30,
      height: 20,
    });

    const text = dimensionWrite()!.text.replace(/\s+/g, ' ');
    expect(text).toContain('hash = COALESCE(hash, $');
    expect(text).toContain('"mimeType" = COALESCE("mimeType", $');
    expect(text).toContain('AND (width IS NULL OR height IS NULL)');
  });

  it('fillImageDimensions writes nothing when the stored image cannot be read', async () => {
    s3Send.mockRejectedValue(Object.assign(new Error('gone'), { name: 'NoSuchKey' }));

    expect(await fillImageDimensions({ id: CREATED_ID, url: UPLOAD_URL })).toBeNull();
    expect(dimensionWrite()).toBeUndefined();
  });

  it('fillImageDimensions reports nothing written when another writer filled the row first', async () => {
    await storePng();
    dbMock.dbWrite.$executeRaw.mockResolvedValue(0 as never);

    expect(await fillImageDimensions({ id: CREATED_ID, url: UPLOAD_URL })).toBeNull();
  });
});
