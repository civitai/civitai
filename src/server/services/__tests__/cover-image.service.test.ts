import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The module under test imports the (very large) image service, the db client and the s3
// helpers only to build its production deps. The behaviour under test is injected, so stub
// those graphs out entirely rather than dragging them into the suite.
const { createImageMock, checkFileExistsMock, getImageUploadBackendMock } = vi.hoisted(() => ({
  createImageMock: vi.fn(),
  checkFileExistsMock: vi.fn(),
  getImageUploadBackendMock: vi.fn(),
}));

vi.mock('~/server/services/image.service', () => ({ createImage: createImageMock }));
vi.mock('~/utils/s3-utils', () => ({
  checkFileExists: checkFileExistsMock,
  getImageUploadBackend: getImageUploadBackendMock,
}));

import type { CoverImageDeps, ReusableCoverImageCandidate } from '../cover-image.service';
import {
  COVER_IMAGE_BLURHASH_TIMEOUT_MS,
  COVER_IMAGE_EXISTS_TIMEOUT_MS,
  COVER_IMAGE_UNAVAILABLE_MESSAGE,
  isReusableCoverImage,
  productionCoverImageDeps,
  RESTRICTED_COVER_IMAGE_MESSAGE,
  resolveCoverImageId,
} from '../cover-image.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { imageUrlOwnersFake } from '~/server/services/__tests__/image-url-ownership.fake';
import { dealCopyCheckFor } from '~/server/services/__tests__/deal-file-copy.fake';

const dbWriteMock = dbMock.dbWrite;

const coverImage = { url: '0d5f0a4e-0000-4000-8000-000000000001', name: 'cover.png' } as any;

function makeDeps(overrides: Partial<CoverImageDeps> = {}): CoverImageDeps {
  return {
    findReusableImageId: vi.fn().mockResolvedValue(null),
    objectExists: vi.fn().mockResolvedValue(true),
    assertUrlUsable: vi.fn().mockResolvedValue(undefined),
    createImage: vi.fn().mockResolvedValue({ id: 999 }),
    logExistenceUnknown: vi.fn(),
    assertUsableAsCover: vi.fn().mockResolvedValue(undefined),
    computeBlurhash: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
}

const unattached: ReusableCoverImageCandidate = {
  id: 10,
  postId: null,
  article: null,
  articleBanner: null,
  _count: { connections: 0, challengesCover: 0, challengeEventCovers: 0 },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('resolveCoverImageId — the client supplied an id (the hot path)', () => {
  it('returns the id without a url lookup or a bucket round-trip', async () => {
    const deps = makeDeps();

    const result = await resolveCoverImageId(
      { coverImage: { ...coverImage, id: 42 }, userId: 7 },
      deps
    );

    expect(result).toBe(42);
    // 🔴 This is the whole point of keeping the check off the hot path: an id-carrying cover
    // must not pay for a url lookup or a HeadObject.
    expect(deps.findReusableImageId).not.toHaveBeenCalled();
    expect(deps.objectExists).not.toHaveBeenCalled();
    expect(deps.createImage).not.toHaveBeenCalled();
  });

  it("runs the call site's own ownership rule and propagates its rejection", async () => {
    const deps = makeDeps();
    const assertOwnership = vi.fn().mockRejectedValue(new Error('Invalid cover image'));

    await expect(
      resolveCoverImageId(
        { coverImage: { ...coverImage, id: 42 }, userId: 7, assertOwnership },
        deps
      )
    ).rejects.toThrow('Invalid cover image');

    expect(assertOwnership).toHaveBeenCalledWith(42);
    expect(deps.createImage).not.toHaveBeenCalled();
  });
});

describe('resolveCoverImageId — an image restricted by its base model', () => {
  const refuse = () => vi.fn().mockRejectedValue(new Error(RESTRICTED_COVER_IMAGE_MESSAGE));

  it('refuses a client-supplied id', async () => {
    const deps = makeDeps({ assertUsableAsCover: refuse() });
    await expect(
      resolveCoverImageId({ coverImage: { ...coverImage, id: 42 }, userId: 7 }, deps)
    ).rejects.toThrow(RESTRICTED_COVER_IMAGE_MESSAGE);
    expect(deps.assertUsableAsCover).toHaveBeenCalledWith(42);
  });

  it("keeps the entity's current cover, so a later flag doesn't block unrelated edits", async () => {
    const deps = makeDeps({ assertUsableAsCover: refuse() });
    await expect(
      resolveCoverImageId(
        { coverImage: { ...coverImage, id: 42 }, userId: 7, currentCoverId: 42 },
        deps
      )
    ).resolves.toBe(42);
  });

  it('keeps the current cover sent back with no url, as an editor who may not see it sends it', async () => {
    const deps = makeDeps({ assertUsableAsCover: refuse() });
    await expect(
      resolveCoverImageId(
        { coverImage: { ...coverImage, id: 42, url: '' }, userId: 7, currentCoverId: 42 },
        deps
      )
    ).resolves.toBe(42);
  });

  it('refuses a reused row', async () => {
    const deps = makeDeps({
      findReusableImageId: vi.fn().mockResolvedValue({ id: 1234, restricted: true }),
    });
    await expect(resolveCoverImageId({ coverImage, userId: 7 }, deps)).rejects.toThrow(
      RESTRICTED_COVER_IMAGE_MESSAGE
    );
  });

  it('keeps a reused row that is already the current cover', async () => {
    const deps = makeDeps({
      findReusableImageId: vi.fn().mockResolvedValue({ id: 1234, restricted: true }),
    });
    await expect(
      resolveCoverImageId({ coverImage, userId: 7, currentCoverId: 1234 }, deps)
    ).resolves.toBe(1234);
  });

  it.each([
    ['a mature restricted image', { nsfwLevel: 4, modelRestricted: true }, true],
    ['a SFW image from a restricting model', { nsfwLevel: 1, modelRestricted: true }, false],
    ['a mature unrestricted image', { nsfwLevel: 8, modelRestricted: false }, false],
  ])('in production, decides %s (refused: %s)', async (_, row, refused) => {
    dbWriteMock.image.findUnique.mockResolvedValue(row as never);
    const result = productionCoverImageDeps.assertUsableAsCover(42);
    if (refused) await expect(result).rejects.toThrow(RESTRICTED_COVER_IMAGE_MESSAGE);
    else await expect(result).resolves.toBeUndefined();
  });

  it("in production, refuses a deal file's scan copy, which no cover may use", async () => {
    dbWriteMock.image.findUnique.mockResolvedValue({
      nsfwLevel: 1,
      modelRestricted: false,
    } as never);
    dbWriteMock.$queryRaw.mockImplementationOnce(dealCopyCheckFor(42));
    await expect(productionCoverImageDeps.assertUsableAsCover(42)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('runs the same check on a reused row that is not the current cover', async () => {
    const deps = makeDeps({
      findReusableImageId: vi.fn().mockResolvedValue({ id: 1234, restricted: false }),
      assertUsableAsCover: refuse(),
    });
    await expect(resolveCoverImageId({ coverImage, userId: 7 }, deps)).rejects.toThrow();
    expect(deps.assertUsableAsCover).toHaveBeenCalledWith(1234);
    await expect(
      resolveCoverImageId({ coverImage, userId: 7, currentCoverId: 1234 }, deps)
    ).resolves.toBe(1234);
  });
});

describe('resolveCoverImageId — no id (a raw upload key)', () => {
  it('reuses an existing row for the same url instead of minting a duplicate', async () => {
    const deps = makeDeps({
      findReusableImageId: vi.fn().mockResolvedValue({ id: 1234, restricted: false }),
    });

    const result = await resolveCoverImageId({ coverImage, userId: 7, currentCoverId: 1234 }, deps);

    expect(result).toBe(1234);
    expect(deps.findReusableImageId).toHaveBeenCalledWith({
      url: coverImage.url,
      userId: 7,
      currentCoverId: 1234,
    });
    // Reuse short-circuits: no bucket call, no insert.
    expect(deps.objectExists).not.toHaveBeenCalled();
    expect(deps.createImage).not.toHaveBeenCalled();
  });

  it('rejects with an actionable error when the object is definitively gone', async () => {
    const deps = makeDeps({ objectExists: vi.fn().mockResolvedValue(false) });

    const error = await resolveCoverImageId({ coverImage, userId: 7 }, deps).catch((e) => e);

    expect(error).toBeInstanceOf(TRPCError);
    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toBe(COVER_IMAGE_UNAVAILABLE_MESSAGE);
    // The row that would have 404'd for every reader is never created.
    expect(deps.createImage).not.toHaveBeenCalled();
  });

  it('refuses a url the caller may not use exactly as it refuses a missing object', async () => {
    const refusal = new TRPCError({
      code: 'BAD_REQUEST',
      message: COVER_IMAGE_UNAVAILABLE_MESSAGE,
    });
    const deps = makeDeps({
      assertUrlUsable: vi.fn(async () => {
        throw refusal;
      }),
    });

    const error = await resolveCoverImageId({ coverImage, userId: 7 }, deps).catch((e) => e);

    expect(error).toBe(refusal);
    expect(deps.assertUrlUsable).toHaveBeenCalledWith({ url: coverImage.url, userId: 7 });
    expect(deps.createImage).not.toHaveBeenCalled();
  });

  it('creates the row when the object is present, dropping the absent id from the payload', async () => {
    const deps = makeDeps();

    // An explicit `id: undefined` is what an optional zod field yields on a real form payload;
    // it must not survive into the insert as a present-but-undefined key.
    const result = await resolveCoverImageId(
      { coverImage: { ...coverImage, id: undefined }, userId: 7 },
      deps
    );

    expect(result).toBe(999);
    expect(deps.createImage).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(deps.createImage).mock.calls[0][0];
    expect(payload).toMatchObject({ url: coverImage.url, userId: 7 });
    expect(payload).not.toHaveProperty('id');
  });

  it('computes the blurhash for a key that arrived without one, so a blurred cover has a placeholder', async () => {
    const blur = { hash: 'LKO2?U%2Tw=w]~RBVZRi};RPxuwH', width: 640, height: 480 };
    const deps = makeDeps({ computeBlurhash: vi.fn().mockResolvedValue(blur) });

    await resolveCoverImageId(
      { coverImage: { ...coverImage, metadata: { size: 1 } }, userId: 7 },
      deps
    );

    expect(deps.computeBlurhash).toHaveBeenCalledWith(coverImage.url);
    expect(vi.mocked(deps.createImage).mock.calls[0][0]).toMatchObject({
      hash: blur.hash,
      width: 640,
      height: 480,
      metadata: { size: 1, hash: blur.hash, width: 640, height: 480 },
    });
  });

  it('keeps a size the client sent over the computed one', async () => {
    const blur = { hash: 'LKO2?U%2Tw=w]~RBVZRi};RPxuwH', width: 640, height: 480 };
    const deps = makeDeps({ computeBlurhash: vi.fn().mockResolvedValue(blur) });

    await resolveCoverImageId(
      { coverImage: { ...coverImage, width: 1280, height: 960 }, userId: 7 },
      deps
    );

    expect(vi.mocked(deps.createImage).mock.calls[0][0]).toMatchObject({
      width: 1280,
      height: 960,
      metadata: { width: 640, height: 480 },
    });
  });

  it('keeps a client-computed hash and never hashes a video', async () => {
    const deps = makeDeps({
      computeBlurhash: vi.fn().mockResolvedValue({ hash: 'x', width: 1, height: 1 }),
    });

    await resolveCoverImageId({ coverImage: { ...coverImage, hash: 'client' }, userId: 7 }, deps);
    await resolveCoverImageId({ coverImage: { ...coverImage, type: 'video' }, userId: 7 }, deps);

    expect(deps.computeBlurhash).not.toHaveBeenCalled();
    expect(vi.mocked(deps.createImage).mock.calls[0][0]).toMatchObject({ hash: 'client' });
  });

  it('still creates the cover when no blurhash could be computed', async () => {
    const deps = makeDeps();

    await expect(resolveCoverImageId({ coverImage, userId: 7 }, deps)).resolves.toBe(999);
    expect(vi.mocked(deps.createImage).mock.calls[0][0]).not.toHaveProperty('hash');
  });

  it('fails OPEN when the bucket could not be consulted at all', async () => {
    // `null` is "we do not know" (no credentials, 403 from a rotated key, network blip).
    // Treating it as absent would turn an infrastructure hiccup into a user-facing rejection.
    const deps = makeDeps({ objectExists: vi.fn().mockResolvedValue(null) });

    await expect(resolveCoverImageId({ coverImage, userId: 7 }, deps)).resolves.toBe(999);
    expect(deps.createImage).toHaveBeenCalledTimes(1);
  });
});

describe('isReusableCoverImage', () => {
  it('accepts a row attached to nothing', () => {
    expect(isReusableCoverImage(unattached)).toBe(true);
  });

  it("accepts the entity's own current cover even though it is attached", () => {
    const ownCover = { ...unattached, article: { id: 5 } };
    expect(isReusableCoverImage(ownCover, unattached.id)).toBe(true);
  });

  it.each([
    ['already covers another article', { article: { id: 5 } }],
    ["is another article's banner", { articleBanner: { id: 5 } }],
    ['belongs to a post', { postId: 3 }],
    ['has image connections', { _count: { ...unattached._count, connections: 1 } }],
    ['covers a challenge', { _count: { ...unattached._count, challengesCover: 1 } }],
    ['covers a challenge event', { _count: { ...unattached._count, challengeEventCovers: 1 } }],
  ])('refuses a row that %s', (_label, overrides) => {
    // Sharing one row across entities is not safe: `Article.coverId` is UNIQUE, and deleting
    // an entity deletes its cover row — which would break whatever else pointed at it.
    expect(isReusableCoverImage({ ...unattached, ...(overrides as object) }, 4321)).toBe(false);
  });
});

describe('productionCoverImageDeps.findReusableImageId', () => {
  it('scopes the url lookup to the caller and applies the reuse predicate', async () => {
    dbWriteMock.image.findMany.mockResolvedValue([
      { ...unattached, id: 20, article: { id: 5 } }, // attached elsewhere -> skipped
      { ...unattached, id: 10 },
    ]);

    const result = await productionCoverImageDeps.findReusableImageId({
      url: coverImage.url,
      userId: 7,
    });

    expect(result).toEqual({ id: 10, restricted: false });
    // 🔴 `Image.url` is the bare object key and is visible in public image URLs. An unscoped
    // lookup would let anyone attach someone else's image by reading a key off the site.
    expect(dbWriteMock.image.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 7, OR: [{ url: coverImage.url }, { sourceKey: coverImage.url }] },
      })
    );
  });

  it('returns null when every row for the url is attached elsewhere', async () => {
    dbWriteMock.image.findMany.mockResolvedValue([{ ...unattached, id: 20, postId: 3 }]);

    await expect(
      productionCoverImageDeps.findReusableImageId({ url: coverImage.url, userId: 7 })
    ).resolves.toBeNull();
  });
});

describe('productionCoverImageDeps.objectExists', () => {
  it('reports unknown (null) rather than absent when the uploads client cannot be built', async () => {
    getImageUploadBackendMock.mockRejectedValue(
      new Error('B2 image upload credentials not configured')
    );

    await expect(productionCoverImageDeps.objectExists(coverImage.url)).resolves.toBeNull();
    expect(checkFileExistsMock).not.toHaveBeenCalled();
  });

  it('probes the uploads bucket the app actually writes to', async () => {
    const s3 = { send: vi.fn() };
    getImageUploadBackendMock.mockResolvedValue({ s3, bucket: 'civitai-media-uploads' });
    checkFileExistsMock.mockResolvedValue(false);

    await expect(productionCoverImageDeps.objectExists(coverImage.url)).resolves.toBe(false);
    expect(checkFileExistsMock).toHaveBeenCalledWith(
      coverImage.url,
      expect.objectContaining({ s3, bucket: 'civitai-media-uploads' })
    );
  });

  it('bounds the probe with an abort signal — this runs on the user-facing save path', async () => {
    // 🔴 The uploads client has SDK-default retries and no request timeout, so without a bound
    // a degraded backend turns this guard into an unbounded wait on someone's save. The signal
    // is created once and shared by every retry attempt, so it bounds every network attempt —
    // it is not a wall-clock cap: an in-flight retry backoff is not interrupted, so worst-case
    // wall time is the budget plus one backoff (see the note on `checkFileExists`).
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const s3 = { send: vi.fn() };
      getImageUploadBackendMock.mockResolvedValue({ s3, bucket: 'civitai-media-uploads' });
      checkFileExistsMock.mockResolvedValue(true);

      await productionCoverImageDeps.objectExists(coverImage.url);

      const options = checkFileExistsMock.mock.calls[0][1];
      expect(options.abortSignal).toBeInstanceOf(AbortSignal);
      expect(options.abortSignal.aborted).toBe(false);
      expect(timeoutSpy).toHaveBeenCalledWith(COVER_IMAGE_EXISTS_TIMEOUT_MS);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('keeps the budget small enough to sit on a user-facing save path', () => {
    // 🔴 Deliberately a CEILING, not `toBe(2000)`. Re-stating the constant would be a
    // change-detector — it can only fail when someone edits the value on purpose, and the fix is
    // to edit the test. What actually needs defending is the invariant the design argument rests
    // on: this is a synchronous cost added to somebody's save, and worst-case wall time is this
    // budget plus one un-interruptible retry backoff. Retuning 2000 → 1500 or 3000 is a normal
    // decision and stays green; widening it to something that would visibly stall a save (the
    // failure mode this bound exists to prevent) does not.
    expect(COVER_IMAGE_EXISTS_TIMEOUT_MS).toBeGreaterThan(0);
    expect(COVER_IMAGE_EXISTS_TIMEOUT_MS).toBeLessThanOrEqual(5000);
  });

  it('keeps the blurhash read small enough to stack on the probe', () => {
    expect(COVER_IMAGE_BLURHASH_TIMEOUT_MS).toBeGreaterThan(0);
    expect(COVER_IMAGE_BLURHASH_TIMEOUT_MS).toBeLessThanOrEqual(5000);
  });
});

describe('resolveCoverImageId with its production deps', () => {
  const OTHER = 8;
  beforeEach(() => {
    getImageUploadBackendMock.mockResolvedValue({ s3: { send: vi.fn() }, bucket: 'uploads' });
    checkFileExistsMock.mockResolvedValue(true);
    createImageMock.mockResolvedValue({ id: 31 });
  });
  afterEach(() => dbWriteMock.$queryRaw.mockReset());

  it('creates the cover without a hash when the stored object cannot be read', async () => {
    dbWriteMock.$queryRaw.mockImplementation(
      imageUrlOwnersFake([{ url: coverImage.url, userId: 7 }])
    );
    getImageUploadBackendMock.mockResolvedValue({
      s3: { send: vi.fn().mockRejectedValue(new Error('SlowDown')) },
      bucket: 'uploads',
    });

    await expect(resolveCoverImageId({ coverImage, userId: 7 })).resolves.toBe(31);
    expect(createImageMock.mock.calls[0][0]).not.toHaveProperty('hash');
  });

  it('refuses a url owned by another user, and creates the row for one the caller owns', async () => {
    dbWriteMock.$queryRaw.mockImplementation(
      imageUrlOwnersFake([{ url: coverImage.url, userId: OTHER }])
    );

    await expect(resolveCoverImageId({ coverImage, userId: 7 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: COVER_IMAGE_UNAVAILABLE_MESSAGE,
    });
    expect(createImageMock).not.toHaveBeenCalled();

    await expect(resolveCoverImageId({ coverImage, userId: OTHER })).resolves.toBe(31);
  });

  describe('a key issued to another user', () => {
    const MODERATOR = 9;
    beforeEach(() => {
      dbWriteMock.$queryRaw.mockImplementation(imageUrlOwnersFake([]));
      redisMock.redis.mGet.mockResolvedValue([String(OTHER)] as never);
    });
    afterEach(() => redisMock.redis.mGet.mockReset());

    it('is refused before a row is created', async () => {
      await expect(resolveCoverImageId({ coverImage, userId: 7 })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: COVER_IMAGE_UNAVAILABLE_MESSAGE,
      });
      expect(createImageMock).not.toHaveBeenCalled();
    });

    it('is refused when someone else uploaded it for the owner', async () => {
      await expect(
        resolveCoverImageId({ coverImage, userId: 7, uploaderId: MODERATOR })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(createImageMock).not.toHaveBeenCalled();
    });

    it('is accepted when that user uploaded it for the owner', async () => {
      redisMock.redis.mGet.mockResolvedValue([String(MODERATOR)] as never);

      await expect(
        resolveCoverImageId({ coverImage, userId: 7, uploaderId: MODERATOR })
      ).resolves.toBe(31);
    });
  });
});
