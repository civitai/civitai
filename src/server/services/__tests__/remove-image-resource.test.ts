import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// Moderators (image.removeResource) and owners (post.removeResourceFromImage) delete the same
// ImageResourceNew row; both must reach search and the image owner's (not the caller's) caches.

vi.mock('~/env/server', () => ({
  env: new Proxy({ LOGGING: [] as string[] } as Record<string, unknown>, {
    get: (target, prop) => {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'string' && (prop.endsWith('_URL') || prop.endsWith('_ENDPOINT')))
        return 'https://test:test@localhost:5432/test';
      if (
        typeof prop === 'string' &&
        /(_CONCURRENCY|_LIMIT|_MS|_PORT|_TIMEOUT|_MAX|_SIZE|_COUNT)$/.test(prop)
      )
        return 1;
      return undefined;
    },
  }),
}));

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: undefined }));

const { removeImageResource } = await import('../image.service');
const { imagesMetricsSearchIndex } = await import('~/server/search-index');

const OWNER_ID = 10;
const IMAGE_ID = 5;
const VERSION_ID = 77;
const REMOVAL = {
  imageId: IMAGE_ID,
  modelVersionId: VERSION_ID,
  userId: 1,
  isModerator: true,
  via: 'image.removeResource',
} as const;

const bustedTags = () =>
  redisMock.redis.del.mock.calls
    .map(([key]) => String(key))
    .filter((key) => key.includes('images-'));

describe('removeImageResource', () => {
  let queueUpdate: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    queueUpdate = vi
      .spyOn(imagesMetricsSearchIndex, 'queueUpdate')
      .mockResolvedValue(undefined as never);
    dbMock.dbRead.image.findFirst.mockResolvedValue({ userId: OWNER_ID, postId: null } as never);
    dbMock.dbWrite.imageResourceNew.delete.mockResolvedValue({
      imageId: IMAGE_ID,
      modelVersionId: VERSION_ID,
    } as never);
  });

  it("busts the image owner's and the version's image caches", async () => {
    await removeImageResource(REMOVAL);

    const tags = bustedTags();
    expect(tags).toContain(`tag:images-user:${OWNER_ID}`);
    expect(tags).toContain(`tag:images-modelVersion:${VERSION_ID}`);
  });

  it('queues the image for a search-index update', async () => {
    await removeImageResource(REMOVAL);

    expect(queueUpdate).toHaveBeenCalledTimes(1);
    expect(queueUpdate.mock.calls[0][0]).toEqual([expect.objectContaining({ id: IMAGE_ID })]);
  });

  it('throws NotFound and deletes nothing when the image is missing', async () => {
    dbMock.dbRead.image.findFirst.mockResolvedValue(null as never);

    await expect(removeImageResource(REMOVAL)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(dbMock.dbWrite.imageResourceNew.delete).not.toHaveBeenCalled();
  });
});
