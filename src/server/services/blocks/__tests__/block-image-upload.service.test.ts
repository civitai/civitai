import { isBlurhashValid } from 'blurhash';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { mp4Clip } from '~/server/utils/__tests__/zip-fixture';

/**
 * App Blocks (Phase-1 seam) — `persistBlockWorkflowOutputImage` redirect-follow
 * regression tests.
 *
 * The real orchestrator output-blob url returns a `301` to a SAME-host content url
 * (a relative `Location`) before the `200 image/jpeg`. The fetch used to run with
 * `redirect:'error'`, which THREW on that normal 301 → every benchmark-grid cell
 * publish failed with "could not fetch the generation output to publish". The fix
 * follows redirects MANUALLY up to `MAX_OUTPUT_REDIRECTS` hops, re-validating the
 * host against `isAllowedOutputHost` BEFORE each hop opens a socket, so the
 * Civitai-hosts-only SSRF bound (PR #3187) still holds for every hop.
 *
 * All network/store/DB deps are mocked — no real fetch / S3 / Prisma / image.service.
 */

const { mockUpload, mockCreateImage } = vi.hoisted(() => ({
  mockUpload: vi.fn(async (..._a: unknown[]): Promise<{ key: string }> => ({ key: 'uuid-key' })),
  mockCreateImage: vi.fn(async (..._a: unknown[]): Promise<{ id: number }> => ({ id: 4242 })),
}));

// The service statically imports getEdgeUrl; stub it so the module graph never
// touches a real cf-images env. dbRead comes from the canonical mock in setup.ts.
vi.mock('~/client-utils/edge-url', () => ({ getEdgeUrl: (u: string) => `edge:${u}` }));
vi.mock('~/utils/s3-utils', () => ({ uploadImageBufferToStore: mockUpload }));
// `createImage` is dynamically imported inside the service.
vi.mock('~/server/services/image.service', () => ({ createImage: mockCreateImage }));

// A minimal fetch Response stand-in. A 3xx carries a `location` header; a 2xx
// carries the body bytes. `body.cancel` is asserted to run on every redirect hop
// (the service frees the socket before the next hop).
type MockResponse = {
  status: number;
  ok: boolean;
  headers: { get: (k: string) => string | null };
  arrayBuffer: () => Promise<ArrayBuffer>;
  body: { cancel: ReturnType<typeof vi.fn> } | null;
};

function redirectResponse(status: number, location: string | null): MockResponse {
  return {
    status,
    ok: false,
    headers: { get: (k: string) => (k.toLowerCase() === 'location' ? location : null) },
    arrayBuffer: async () => new ArrayBuffer(0),
    body: { cancel: vi.fn(async () => undefined) },
  };
}

// Valid JPEG: magic bytes ff d8 ff, padded past the 12-byte sniff minimum.
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 0)]);

function imageResponse(
  bytes: Buffer = JPEG_BYTES,
  headers: Record<string, string> = {}
): MockResponse {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status: 200,
    ok: true,
    headers: { get: (k: string) => lower[k.toLowerCase()] ?? null },
    arrayBuffer: async () => {
      const ab = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(ab).set(bytes);
      return ab;
    },
    body: null,
  };
}

// Mirror of the service's module-private MAX_OUTPUT_REDIRECTS (the too-many-
// redirects test below pins the bound; the service const isn't exported).
const MAX_OUTPUT_REDIRECTS_EXPECTED = 3;

const fetchMock = vi.fn();

async function callPersist(
  imageUrl: string,
  dims: { width: number | null; height: number | null } = { width: 1024, height: 1024 }
) {
  const { persistBlockWorkflowOutputImage } = await import('../block-image-upload.service');
  return persistBlockWorkflowOutputImage({
    imageUrl,
    ...dims,
    userId: 7,
    appId: 'oc_app_1',
  });
}

async function captureError(
  fn: () => Promise<unknown>
): Promise<{ code?: string; message?: string }> {
  try {
    await fn();
    throw new Error('expected the publish to reject, but it resolved');
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return { code: e.code, message: e.message };
  }
}

describe('persistBlockWorkflowOutputImage — orchestrator output-blob redirect follow', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    mockUpload.mockReset().mockResolvedValue({ key: 'uuid-key' });
    mockCreateImage.mockReset().mockResolvedValue({ id: 4242 });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const OUTPUT_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/abc.jpeg?sig=xyz';

  it('301 same-host → 200 jpeg PUBLISHES (the exact regression this fixes)', async () => {
    const redirect = redirectResponse(301, '/v2/consumer/blobs/content/b64payload');
    fetchMock.mockResolvedValueOnce(redirect).mockResolvedValueOnce(imageResponse());

    const res = await callPersist(OUTPUT_URL);

    expect(res).toEqual({ imageId: 4242 });
    // Two fetches: the 301, then the resolved SAME-host content url.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(OUTPUT_URL);
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://orchestration.civitai.com/v2/consumer/blobs/content/b64payload'
    );
    // Both hops used manual redirect handling.
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
    // The redirect body's socket was freed before the next hop.
    expect(redirect.body?.cancel).toHaveBeenCalledTimes(1);
    // The image was stored + a bare row created.
    expect(mockUpload).toHaveBeenCalledTimes(1);
    expect(mockUpload.mock.calls[0][1]).toMatchObject({ contentType: 'image/jpeg' });
    expect(mockCreateImage).toHaveBeenCalledTimes(1);
    expect(mockCreateImage.mock.calls[0][0]).toMatchObject({
      url: 'uuid-key',
      mimeType: 'image/jpeg',
      userId: 7,
      blockProvenance: { key: 'blockPublishedAppId', appId: 'oc_app_1' },
    });
  });

  it('direct 200 (no redirect) still publishes', async () => {
    fetchMock.mockResolvedValueOnce(imageResponse());
    const res = await callPersist(OUTPUT_URL);
    expect(res).toEqual({ imageId: 4242 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockCreateImage).toHaveBeenCalledTimes(1);
  });

  it('redirect to an OFF-allowlist host is REJECTED before opening its socket', async () => {
    // First hop 301s to an attacker host. The second fetch must NEVER happen —
    // the loop re-validates the host at the TOP of the next iteration.
    fetchMock.mockResolvedValueOnce(redirectResponse(301, 'https://evil.example.com/x.jpg'));

    const err = await captureError(() => callPersist(OUTPUT_URL));
    expect(err.code).toBe('BAD_REQUEST');
    expect(err.message).toBe('output url is not an allowed generation host');
    // Only the first (allowlisted) fetch ran; the evil host was never fetched.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('too many redirects (> MAX_OUTPUT_REDIRECTS same-host hops) → BAD_REQUEST', async () => {
    // Endless same-host 301 chain. The bound stops it at MAX_OUTPUT_REDIRECTS (3):
    // hops 0,1,2 follow, the 4th 3xx (hops===3) throws — so 4 fetches total.
    fetchMock.mockResolvedValue(
      redirectResponse(301, 'https://orchestration.civitai.com/v2/consumer/blobs/next')
    );
    const err = await captureError(() => callPersist(OUTPUT_URL));
    expect(err.code).toBe('BAD_REQUEST');
    expect(err.message).toBe('could not fetch the generation output to publish');
    expect(fetchMock).toHaveBeenCalledTimes(MAX_OUTPUT_REDIRECTS_EXPECTED + 1);
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('an off-allowlist STARTING url is rejected with no fetch at all', async () => {
    const err = await captureError(() => callPersist('https://evil.example.com/x.jpg'));
    expect(err.code).toBe('BAD_REQUEST');
    expect(err.message).toBe('output url is not an allowed generation host');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a 3xx with NO Location header → BAD_REQUEST (unfollowable)', async () => {
    fetchMock.mockResolvedValueOnce(redirectResponse(302, null));
    const err = await captureError(() => callPersist(OUTPUT_URL));
    expect(err.code).toBe('BAD_REQUEST');
    expect(err.message).toBe('could not fetch the generation output to publish');
    expect(mockCreateImage).not.toHaveBeenCalled();
  });
});

/**
 * The blurhash placeholder. An on-site upload stores `metadata.hash/width/height` (computed in
 * the browser) and `MediaHash` needs all three to draw the blurred placeholder while the image
 * loads; a published workflow output used to get `metadata: { size }` only, so its tile was
 * blank until the image arrived. These run the real sharp decode on real bytes.
 */
describe('persistBlockWorkflowOutputImage — blurhash placeholder', () => {
  const OUTPUT_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/abc.png?sig=xyz';

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    mockUpload.mockReset().mockResolvedValue({ key: 'uuid-key' });
    mockCreateImage.mockReset().mockResolvedValue({ id: 4242 });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createImageArg() {
    expect(mockCreateImage).toHaveBeenCalledTimes(1);
    return mockCreateImage.mock.calls[0][0] as {
      hash?: string | null;
      width?: number | null;
      height?: number | null;
      metadata?: Record<string, unknown>;
    };
  }

  it('stores the hash and the measured size in metadata, as an on-site upload does', async () => {
    const png = await sharp({
      create: { width: 300, height: 200, channels: 3, background: { r: 200, g: 40, b: 40 } },
    })
      .png()
      .toBuffer();
    fetchMock.mockResolvedValueOnce(imageResponse(png));

    await callPersist(OUTPUT_URL, { width: null, height: null });

    const arg = createImageArg();
    const hash = arg.metadata?.hash;
    expect(typeof hash).toBe('string');
    expect(isBlurhashValid(hash as string).result).toBe(true);
    expect(arg.metadata).toEqual({ size: png.byteLength, hash, width: 300, height: 200 });
    // The `Image.hash` column, which the on-site path sets from the same value.
    expect(arg.hash).toBe(hash);
    // The orchestrator supplied no dimensions, so the columns come from the bytes.
    expect({ width: arg.width, height: arg.height }).toEqual({ width: 300, height: 200 });
  });

  it('keeps the orchestrator-supplied dimension columns when it supplied them', async () => {
    const png = await sharp({
      create: { width: 300, height: 200, channels: 3, background: { r: 8, g: 8, b: 8 } },
    })
      .png()
      .toBuffer();
    fetchMock.mockResolvedValueOnce(imageResponse(png));

    await callPersist(OUTPUT_URL, { width: 1216, height: 832 });

    const arg = createImageArg();
    expect({ width: arg.width, height: arg.height }).toEqual({ width: 1216, height: 832 });
    expect(arg.metadata).toMatchObject({ width: 300, height: 200 });
  });

  it('still publishes, without a placeholder, when the bytes cannot be decoded', async () => {
    // Passes the magic-byte sniff (JPEG SOI) but is not a decodable image.
    fetchMock.mockResolvedValueOnce(imageResponse(JPEG_BYTES));

    const res = await callPersist(OUTPUT_URL, { width: null, height: null });

    expect(res).toEqual({ imageId: 4242 });
    const arg = createImageArg();
    // Exactly the pre-change shape: no hash/width/height keys at all.
    expect(arg.metadata).toEqual({ size: JPEG_BYTES.byteLength });
    expect(arg.hash).toBeUndefined();
    expect(arg.width).toBeUndefined();
    expect(arg.height).toBeUndefined();
  });
});

describe('persistBlockWorkflowOutputImage — video output', () => {
  const OUTPUT_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/clip.mp4?sig=xyz';
  // A playable-shaped 5 s MP4: the sniffer reads its `ftyp`, the length reader its tables.
  const MP4_BYTES = mp4Clip({ seconds: 5 });
  // Only an `ftyp` box: an MP4 to the sniffer, with no length the reader can find.
  const UNREADABLE_MP4 = Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from('ftypisom\0\0\0\0isomiso2', 'latin1'),
    Buffer.alloc(64, 0),
  ]);

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    mockUpload.mockReset().mockResolvedValue({ key: 'uuid-key' });
    mockCreateImage.mockReset().mockResolvedValue({ id: 4242 });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function publish(bytes: Buffer, mediaType: string | null) {
    fetchMock.mockResolvedValueOnce(imageResponse(bytes));
    const { persistBlockWorkflowOutputImage } = await import('../block-image-upload.service');
    return persistBlockWorkflowOutputImage({
      imageUrl: OUTPUT_URL,
      width: 800,
      height: 992,
      mediaType,
      userId: 7,
      appId: 'oc_app_1',
    });
  }

  it('publishes a declared video as a video row with its video mime type and length', async () => {
    await expect(publish(MP4_BYTES, 'video')).resolves.toEqual({ imageId: 4242 });

    expect(mockUpload.mock.calls[0][1]).toMatchObject({ contentType: 'video/mp4' });
    expect(mockCreateImage).toHaveBeenCalledTimes(1);
    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    expect(arg).toMatchObject({
      url: 'uuid-key',
      type: 'video',
      mimeType: 'video/mp4',
      width: 800,
      height: 992,
    });
    // Exactly these keys: no blurhash, and the duration a clip-length cap reads.
    expect(arg.hash).toBeUndefined();
    expect(arg.metadata).toEqual({ size: MP4_BYTES.byteLength, duration: 5 });
  });

  it('records the longest length the file states, as a clip-length cap must see', async () => {
    // Header claims 3 s, the samples span 5 s.
    const understated = mp4Clip({ seconds: 5, headerSeconds: 3 });
    await publish(understated, 'video');

    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.metadata).toEqual({ size: understated.byteLength, duration: 5 });
  });

  it('keeps the orchestrator dimensions when the video length cannot be read', async () => {
    await expect(publish(UNREADABLE_MP4, 'video')).resolves.toEqual({ imageId: 4242 });

    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    expect(arg).toMatchObject({ type: 'video', mimeType: 'video/mp4', width: 800, height: 992 });
    expect(arg.metadata).toEqual({ size: UNREADABLE_MP4.byteLength });
  });

  it.each([
    ['an image', JPEG_BYTES, 'image'],
    ['a video', MP4_BYTES, 'video'],
  ])('creates %s row with default ingestion, so it is really scanned', async (_, bytes, type) => {
    await publish(bytes, type);

    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.type).toBe(type);
    // Any of these would publish the row without a real scan, or with a preset verdict.
    expect(arg).not.toHaveProperty('skipIngestion');
    expect(arg).not.toHaveProperty('ingestion');
    expect(arg).not.toHaveProperty('nsfwLevel');
  });

  it('🔴 publishes video bytes on an output that declared no type as a video row', async () => {
    // Some step outputs reach the projection without a blob `type`; the bytes decide.
    await expect(publish(MP4_BYTES, null)).resolves.toEqual({ imageId: 4242 });
    expect(mockUpload.mock.calls[0][1]).toMatchObject({ contentType: 'video/mp4' });
    expect(mockCreateImage.mock.calls[0][0]).toMatchObject({
      type: 'video',
      mimeType: 'video/mp4',
    });
  });

  it('publishes image bytes on an output that declared no type as an image row', async () => {
    await expect(publish(JPEG_BYTES, null)).resolves.toEqual({ imageId: 4242 });
    expect(mockCreateImage.mock.calls[0][0]).toMatchObject({ type: 'image' });
  });

  it('refuses bytes that are neither image nor video on an output that declared no type', async () => {
    const err = await captureError(() => publish(Buffer.from('not media at all'), null));
    expect(err).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'generation output is not a supported image or video',
    });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it.each([['image'], ['audio']])(
    'refuses video bytes on an output declared %s',
    async (mediaType) => {
      const err = await captureError(() => publish(MP4_BYTES, mediaType));
      expect(err.code).toBe('BAD_REQUEST');
      expect(mockUpload).not.toHaveBeenCalled();
      expect(mockCreateImage).not.toHaveBeenCalled();
    }
  );

  it('refuses a declared video whose bytes are not MP4 or WebM', async () => {
    const err = await captureError(() => publish(JPEG_BYTES, 'video'));
    expect(err).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'generation output is not a supported video',
    });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });
});
