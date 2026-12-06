import { describe, expect, it, vi } from 'vitest';

const { afterCommentsV3Deleted } = await import('~/server/services/commentv3/moderation.service');
const { countedKinds } = await import('~/server/services/commentv3/comment-counts');
const metrics = await import('~/server/metrics');

const removed = (id: number, entityType: string, entityId: number) => ({
  id,
  userId: 1,
  entityType,
  entityId,
  parentId: null,
});

describe('afterCommentsV3Deleted', () => {
  it("queues each touched section's comment count once", async () => {
    const post = { queueUpdate: vi.fn(async () => undefined) };
    const bounty = { queueUpdate: vi.fn(async () => undefined) };
    await afterCommentsV3Deleted(
      [
        removed(1, 'post', 5),
        removed(2, 'post', 5),
        removed(3, 'post', 6),
        removed(4, 'bounty', 7),
      ],
      { post, bounty }
    );
    expect(post.queueUpdate.mock.calls).toEqual([[[5, 6]]]);
    expect(bounty.queueUpdate.mock.calls).toEqual([[[7]]]);
  });

  it('does not reject when queueing fails, as the delete has already committed', async () => {
    const post = { queueUpdate: vi.fn(async () => Promise.reject(new Error('redis down'))) };
    await expect(
      afterCommentsV3Deleted([removed(1, 'post', 5)], { post })
    ).resolves.toBeUndefined();
    expect(post.queueUpdate).toHaveBeenCalled();
  });
});

// The default queues by key, not through the processors, so a kind that names no processor would
// queue updates nothing reads.
it('queues each counted kind under a metric processor that reads it', () => {
  const names = Object.values(metrics).flatMap((m) =>
    m && typeof m === 'object' && 'name' in m && typeof m.name === 'string'
      ? [m.name.toLowerCase()]
      : []
  );
  expect(names).toEqual(expect.arrayContaining(countedKinds));
});
