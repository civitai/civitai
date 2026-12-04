import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as Metadata from '~/utils/metadata';
import type * as S3Utils from '~/utils/s3-utils';

/**
 * `addPostImage` reads an upload's embedded metadata from storage when the caller sent none, and
 * resolves a server-posted generation output's source from its workflow.
 *
 * The post.service import scaffold mirrors update-post-image-hidemeta-bust.test.ts.
 */

const KEY = '6f1c2b9e-3a4d-4e5f-8a7b-9c0d1e2f3a4b';
const UPLOAD_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

const mocks = vi.hoisted(() => ({
  readImageUploadObjectHead: vi.fn(),
  getMetadata: vi.fn(),
  fetch: vi.fn(),
  getWorkflow: vi.fn(),
}));

vi.mock('~/server/services/orchestrator/workflows', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getWorkflow: mocks.getWorkflow,
}));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: vi.fn(async () => 'token'),
}));

vi.mock('~/server/events/points/hooks', () => ({
  onStorySparkLost: vi.fn(),
  onStorySparkPostsHidden: vi.fn(),
}));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  readImageUploadObjectHead: mocks.readImageUploadObjectHead,
}));
vi.mock('~/utils/metadata', async (importOriginal) => ({
  ...(await importOriginal<typeof Metadata>()),
  getMetadata: mocks.getMetadata,
}));

// --- infra scaffold (mirrors contest-entry-resource-gate.test.ts) ---------------------
// `~/server/redis/client` is covered by the canonical mock registered in src/__tests__/setup.ts,
// which supplies redis/sysRedis plus the REAL key tables. The local stub this replaces returned a
// self-vivifying proxy for every REDIS_*_KEYS lookup, so any key the code composed came back as the
// same placeholder — nothing here asserts a key, so the swap changes no assertion.
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
vi.mock('@civitai/db', () => ({
  createLagTracker: vi.fn(() => ({})),
  loadDbEnv: vi.fn(() => ({})),
}));
vi.mock('~/server/db/pgDb', () => ({ pgDbReadLong: {}, pgDbRead: {}, pgDbWrite: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  preventReplicationLag: vi.fn(),
  preventReplicationLagBatch: vi.fn(),
}));
vi.mock('~/server/search-index', () => ({}));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));

// Every cache post.service imports — each a stub whose methods are no-op vi.fns. (Named
// exports must be statically present for ESM import binding; a Proxy has no own keys.)
vi.mock('~/server/redis/caches', () => {
  const cacheStub = () => ({
    refresh: vi.fn().mockResolvedValue(undefined),
    bust: vi.fn().mockResolvedValue(undefined),
    fetch: vi.fn(),
    refreshMany: vi.fn(),
  });
  return {
    imageMetaCache: cacheStub(),
    imageResourcesCache: cacheStub(),
    modelVersionAccessCache: cacheStub(),
    postStatCache: cacheStub(),
    thumbnailCache: cacheStub(),
    imageMetadataCache: cacheStub(),
    userBasicCache: cacheStub(),
    userImageVideoCountCaches: cacheStub(),
    userPostCountCache: cacheStub(),
  };
});

vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));

// The heavy image.service graph — replaced wholesale with the named exports post.service imports.
vi.mock('~/server/services/image.service', () => ({
  createImage: vi.fn(),
  createImageResources: vi.fn(),
  deleteImageFromS3: vi.fn(),
  deleteImagesForModelVersionCache: vi.fn(),
  getImagesForPosts: vi.fn(),
  imagesForModelVersionsCache: { refresh: vi.fn() },
  enqueueImageIngestion: vi.fn(),
  invalidateManyImageExistence: vi.fn(),
  purgeResizeCache: vi.fn(),
  queueImageSearchIndexUpdate: vi.fn(),
}));

// Other sibling services post.service imports — mocked so their graphs aren't evaluated.
vi.mock('~/server/services/collection.service', () => ({
  getCollectionById: vi.fn(),
  getUserCollectionPermissionsById: vi.fn(),
  removeEntityFromAllCollections: vi.fn(),
}));
vi.mock('~/server/services/cosmetic.service', () => ({ getCosmeticsForEntity: vi.fn() }));
vi.mock('~/server/services/post-collection-visibility', () => ({ canViewCollectionPost: vi.fn() }));
vi.mock('~/server/services/tag.service', () => ({
  findOrCreateTagsByName: vi.fn(),
  getVotableImageTags: vi.fn(),
}));
vi.mock('~/server/services/technique.service', () => ({ getTechniqueForWorkflow: vi.fn() }));
vi.mock('~/server/services/tool.service', () => ({
  getToolByAlias: vi.fn(),
  getToolByDomain: vi.fn(),
  getToolByName: vi.fn(),
}));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedLinkDomain: vi.fn(),
  throwOnBlockedUserContent: vi.fn(),
}));

const { addPostImage } = await import('~/server/services/post.service');
const { signProvenance } = await import('~/server/services/orchestrator/remix-provenance');

const user = { id: 5 } as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.readImageUploadObjectHead.mockResolvedValue(UPLOAD_BYTES);
  mocks.getMetadata.mockResolvedValue({ prompt: 'a lighthouse' });
  // Stop right after metadata extraction: the post lookup misses and addPostImage throws.
  dbMock.dbRead.post.findFirst.mockResolvedValue(null);
});

describe('addPostImage — metadata of an upload sent without meta', () => {
  it('parses the bytes read from the upload store, never a CDN url', async () => {
    await expect(
      addPostImage({ url: KEY, type: 'image', postId: 1, user } as never)
    ).rejects.toThrow();

    expect(mocks.readImageUploadObjectHead).toHaveBeenCalledWith(KEY, {
      maxBytes: 8 * 1024 * 1024,
    });
    expect(mocks.getMetadata).toHaveBeenCalledTimes(1);
    expect(mocks.getMetadata).toHaveBeenCalledWith(UPLOAD_BYTES);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('does not read the upload when the caller supplied meta', async () => {
    await expect(
      addPostImage({ url: KEY, type: 'image', postId: 1, user, meta: { prompt: 'x' } } as never)
    ).rejects.toThrow();

    expect(mocks.readImageUploadObjectHead).not.toHaveBeenCalled();
    expect(mocks.getMetadata).not.toHaveBeenCalled();
  });

  it('creates the image as a client url', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    const { createImage } = await import('~/server/services/image.service');

    await addPostImage({ url: KEY, type: 'image', postId: 1, user } as never).catch(() => null);

    expect(vi.mocked(createImage)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: KEY, userId: 5, clientUrl: true })
    );
  });

  it('records the generator output an image came from, and keeps it out of the image row', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    const { createImage, createImageResources } = await import('~/server/services/image.service');
    vi.mocked(createImage).mockResolvedValueOnce({ id: 77 } as never);
    vi.mocked(createImageResources).mockResolvedValueOnce(undefined as never);
    const generatedOutput = { workflowId: 'wf-1', blobId: 'blob-1' };

    await addPostImage({
      url: KEY,
      type: 'image',
      postId: 1,
      user,
      generatedOutput,
    } as never).catch(() => null);

    expect(vi.mocked(createImage).mock.calls[0][0]).not.toHaveProperty('generatedOutput');
    expect(dbMock.dbWrite.generatedImageSource.create).toHaveBeenCalledExactlyOnceWith({
      data: { imageId: 77, workflowId: 'wf-1', blobId: 'blob-1' },
    });
  });

  it('still adds the image when recording its generator output fails (table not migrated yet)', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    const { createImage, createImageResources } = await import('~/server/services/image.service');
    vi.mocked(createImage).mockResolvedValueOnce({ id: 77 } as never);
    vi.mocked(createImageResources).mockResolvedValueOnce(undefined as never);
    dbMock.dbWrite.generatedImageSource.create.mockRejectedValueOnce(
      new Error('relation "GeneratedImageSource" does not exist')
    );

    await addPostImage({
      url: KEY,
      type: 'image',
      postId: 1,
      user,
      generatedOutput: { workflowId: 'wf-1', blobId: 'blob-1' },
    } as never).catch(() => null);

    expect(dbMock.dbWrite.generatedImageSource.create).toHaveBeenCalledExactlyOnceWith({
      data: { imageId: 77, workflowId: 'wf-1', blobId: 'blob-1' },
    });
    expect(dbMock.dbWrite.image.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 77 } })
    );
  });

  it("puts a new image after a post's storyline text items, whatever index the client sent", async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.postText.findFirst.mockResolvedValueOnce({ index: 8 } as never);
    dbMock.dbWrite.image.aggregate.mockResolvedValueOnce({ _max: { index: 3 } } as never);
    const { createImage } = await import('~/server/services/image.service');

    await addPostImage({ url: KEY, type: 'image', postId: 1, user, index: 2 } as never).catch(
      () => null
    );

    expect(vi.mocked(createImage)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ index: 9 })
    );
  });

  it('puts a new image after the last image when that comes after the last text', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.postText.findFirst.mockResolvedValueOnce({ index: 2 } as never);
    dbMock.dbWrite.image.aggregate.mockResolvedValueOnce({ _max: { index: 5 } } as never);
    const { createImage } = await import('~/server/services/image.service');

    await addPostImage({ url: KEY, type: 'image', postId: 1, user, index: 0 } as never).catch(
      () => null
    );

    expect(vi.mocked(createImage)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ index: 6 })
    );
  });

  it('keeps the index the client sent on a post with no text items', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.postText.findFirst.mockResolvedValueOnce(null as never);
    const { createImage } = await import('~/server/services/image.service');

    await addPostImage({ url: KEY, type: 'image', postId: 1, user, index: 2 } as never).catch(
      () => null
    );

    expect(vi.mocked(createImage)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ index: 2 })
    );
  });

  it('puts a new image last when another image already holds the index the client sent', async () => {
    // No image that may be hidden sits at or after 2, but a visible image holds index 2 already.
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.postText.findFirst.mockResolvedValueOnce(null as never);
    dbMock.dbWrite.image.findFirst.mockResolvedValueOnce({ id: 12 } as never);
    dbMock.dbWrite.image.aggregate
      .mockResolvedValueOnce({ _max: { index: 0 } } as never) // images that may be hidden
      .mockResolvedValueOnce({ _max: { index: 5 } } as never); // every image
    const { createImage } = await import('~/server/services/image.service');

    await addPostImage({ url: KEY, type: 'image', postId: 1, user, index: 2 } as never).catch(
      () => null
    );

    expect(vi.mocked(createImage)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ index: 6 })
    );
  });

  it('puts a new image last when the client sends an index ahead of an image that may be hidden', async () => {
    // A free index (1, a gap) or a negative one would put the upload ahead of the held image at 3.
    for (const sent of [1, -1]) {
      vi.clearAllMocks();
      dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
      dbMock.dbRead.image.findFirst.mockResolvedValue(null);
      dbMock.dbWrite.postText.findFirst.mockResolvedValueOnce(null as never);
      dbMock.dbWrite.image.findFirst.mockResolvedValueOnce(null as never);
      dbMock.dbWrite.image.aggregate
        .mockResolvedValueOnce({ _max: { index: 3 } } as never)
        .mockResolvedValueOnce({ _max: { index: 3 } } as never);
      const { createImage } = await import('~/server/services/image.service');

      await addPostImage({ url: KEY, type: 'image', postId: 1, user, index: sent } as never).catch(
        () => null
      );

      expect(vi.mocked(createImage)).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ index: 4 })
      );
    }
  });

  it('keeps the index of each of several parallel uploads to a fresh post', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.postText.findFirst.mockResolvedValue(null as never);
    dbMock.dbWrite.image.findFirst.mockResolvedValue(null as never);
    const { createImage } = await import('~/server/services/image.service');

    await Promise.all(
      [0, 1, 2].map((index) =>
        addPostImage({
          url: `${KEY}${index}`,
          type: 'image',
          postId: 1,
          user,
          index,
        } as never).catch(() => null)
      )
    );

    const indexes = vi
      .mocked(createImage)
      .mock.calls.map(([args]) => (args as { index: number }).index);
    expect([...indexes].sort()).toEqual([0, 1, 2]);
  });

  it('sends an upload to a judge-rated collection through the normal scan', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({
      userId: 5,
      collection: { metadata: { judgesApplyBrowsingLevel: true } },
    } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    const { createImage } = await import('~/server/services/image.service');

    await addPostImage({ url: KEY, type: 'image', postId: 1, user } as never).catch(() => null);

    expect(vi.mocked(createImage)).toHaveBeenCalledTimes(1);
    const args = vi.mocked(createImage).mock.calls[0][0] as Record<string, unknown>;
    expect(args.skipIngestion).toBeFalsy();
  });

  it('creates a server-minted url without the client url flag', async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    const { createImage } = await import('~/server/services/image.service');

    await addPostImage({
      url: KEY,
      type: 'image',
      postId: 1,
      user,
      serverMintedUrl: true,
    } as never).catch(() => null);

    expect(vi.mocked(createImage)).toHaveBeenCalledTimes(1);
    const args = vi.mocked(createImage).mock.calls[0][0] as Record<string, unknown>;
    expect(args.clientUrl).toBeUndefined();
    expect(args).not.toHaveProperty('serverMintedUrl');
  });

  it('still proceeds when the upload cannot be read', async () => {
    mocks.readImageUploadObjectHead.mockRejectedValue(new Error('NoSuchKey'));

    await expect(
      addPostImage({ url: KEY, type: 'image', postId: 1, user } as never)
    ).rejects.toThrow(/^No post with id 1$/);
    expect(mocks.readImageUploadObjectHead).toHaveBeenCalledTimes(1);
    expect(dbMock.dbRead.post.findFirst).toHaveBeenCalledTimes(1);
  });
});

describe('addPostImage — a generation output posted by the server', () => {
  it("writes the source the workflow's signed provenance names", async () => {
    // Headless posts (Remix Apps' Post) carry no meta; the workflow id is their only provenance.
    dbMock.dbRead.post.findFirst.mockResolvedValue({ userId: 5, collection: null } as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue(null);
    mocks.getWorkflow.mockResolvedValue({
      id: 'wf-1',
      metadata: { provenance: signProvenance({ userId: 5, sourceImageIds: [900] }) },
    });
    const { createImage } = await import('~/server/services/image.service');

    await addPostImage({
      url: KEY,
      type: 'image',
      postId: 1,
      user,
      meta: { prompt: 'x' },
      generationWorkflowId: 'wf-1',
      serverMintedUrl: true,
    } as never).catch(() => null);

    expect(mocks.getWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ path: { workflowId: 'wf-1' } })
    );
    expect(vi.mocked(createImage)).toHaveBeenCalledTimes(1);
    const args = vi.mocked(createImage).mock.calls[0][0] as Record<string, unknown>;
    expect(args.verifiedSourceImageIds).toEqual([900]);
    expect(args).not.toHaveProperty('generationWorkflowId');
  });
});
