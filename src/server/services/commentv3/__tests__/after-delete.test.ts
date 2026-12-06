import { describe, expect, it, vi } from 'vitest';

const { afterCommentsV3Deleted } = await import('~/server/services/commentv3/moderation.service');

const removed = (id: number, entityType: string, entityId: number) => ({
  id,
  userId: 1,
  entityType,
  entityId,
});

describe('afterCommentsV3Deleted', () => {
  it("queues each touched section's comment count once", async () => {
    const post = { queueUpdate: vi.fn(async () => undefined) };
    const bounty = { queueUpdate: vi.fn(async () => undefined) };
    await afterCommentsV3Deleted(
      [removed(1, 'post', 5), removed(2, 'post', 5), removed(3, 'bounty', 7)],
      { post, bounty }
    );
    expect(post.queueUpdate.mock.calls).toEqual([[[5]]]);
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
