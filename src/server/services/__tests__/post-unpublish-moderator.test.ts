import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

const mocks = vi.hoisted(() => ({
  queueImageSearchIndexUpdate: vi.fn(),
  refreshPostCount: vi.fn(),
  refreshMediaCount: vi.fn(),
}));

vi.mock('~/server/services/image.service', () => ({
  queueImageSearchIndexUpdate: mocks.queueImageSearchIndexUpdate,
}));
vi.mock('~/server/redis/caches', () => ({
  userPostCountCache: { refresh: mocks.refreshPostCount },
  userImageVideoCountCaches: { refresh: mocks.refreshMediaCount },
}));

const { takeDownPost } = await import('~/server/services/post.service');

const takeDown = () =>
  takeDownPost({ postId: 55, key: 'manual', kind: 'other', moderatorId: 7, reason: 'r' });

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.image.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);
});

// The row change itself is in post-takedown.pglite.test.ts; this is what follows it.
describe('takeDownPost', () => {
  it('takes a public post out of the search index and refreshes the author counts', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 55, userId: 900, wasPublic: true }]);
    await expect(takeDown()).resolves.toEqual({ takenDown: true });
    expect(mocks.queueImageSearchIndexUpdate).toHaveBeenCalledWith({
      ids: [1, 2],
      action: 'Delete',
    });
    expect(mocks.refreshPostCount).toHaveBeenCalledWith([900]);
    expect(mocks.refreshMediaCount).toHaveBeenCalledWith([900]);
  });

  it('marks a post that was already down without touching the index or counts', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 55, userId: 900, wasPublic: false }]);
    await expect(takeDown()).resolves.toEqual({ takenDown: true });
    expect(mocks.queueImageSearchIndexUpdate).not.toHaveBeenCalled();
    expect(mocks.refreshPostCount).not.toHaveBeenCalled();
  });

  it('reports a missing post', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
    await expect(takeDown()).resolves.toEqual({ takenDown: false });
    expect(mocks.queueImageSearchIndexUpdate).not.toHaveBeenCalled();
  });
});
