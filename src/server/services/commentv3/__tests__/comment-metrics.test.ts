import { describe, expect, it, vi } from 'vitest';
import { emitCommentMetricDeltas } from '~/server/services/commentv3/comment-metrics';

type Sent = { entityId: number; userId: number; amount: number };

/**
 * What the metric pipeline keeps: one event per (entity, metric, userId, second). Every event below
 * is sent in the same second, so a second event on the same key replaces the first.
 */
async function pipeline(changes: Parameters<typeof emitCommentMetricDeltas>[0]) {
  const kept = new Map<string, Sent>();
  await emitCommentMetricDeltas(changes, async ({ entityId, userId, amount }) => {
    kept.set(`${entityId}:${userId}`, { entityId, userId, amount });
  });
  return [...kept.values()];
}

describe('emitCommentMetricDeltas', () => {
  it('counts two top-level comments by one author removed in one transaction as 2', async () => {
    expect(
      await pipeline([
        { entityType: 'image', entityId: 5, userId: 7, delta: -1 },
        { entityType: 'image', entityId: 5, userId: 7, delta: -1 },
        { entityType: 'image', entityId: 5, userId: 8, delta: -1 },
      ])
    ).toEqual([
      { entityId: 5, userId: 7, amount: -2 },
      { entityId: 5, userId: 8, amount: -1 },
    ]);
  });

  it('moves the count from the source image to the target, and ignores other sections', async () => {
    expect(
      await pipeline([
        { entityType: 'image', entityId: 1, userId: 7, delta: -1 },
        { entityType: 'image', entityId: 2, userId: 7, delta: 1 },
        { entityType: 'post', entityId: 3, userId: 7, delta: -1 },
      ])
    ).toEqual([
      { entityId: 1, userId: 7, amount: -1 },
      { entityId: 2, userId: 7, amount: 1 },
    ]);
  });

  it('sends nothing for changes that cancel out', async () => {
    const emit = vi.fn(async () => undefined);
    await emitCommentMetricDeltas(
      [
        { entityType: 'image', entityId: 1, userId: 7, delta: -1 },
        { entityType: 'image', entityId: 1, userId: 7, delta: 1 },
      ],
      emit
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it('does not reject when sending fails, as the write has already committed', async () => {
    await expect(
      emitCommentMetricDeltas([{ entityType: 'image', entityId: 1, userId: 7, delta: -1 }], () =>
        Promise.reject(new Error('kafka down'))
      )
    ).resolves.toBeUndefined();
  });
});
